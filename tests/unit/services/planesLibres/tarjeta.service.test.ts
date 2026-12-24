/**
 * Planes libres E4 (R34, R37, E7): la tarjeta que la dueña guarda para el día que termina su plan. La base es un arreglo en memoria
 * (los apuntes y la revisión del negocio) y la transacción va en fila, como la forma el candado del plan.
 */
import { prismaMock } from '@tests/__helpers__/setup'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockFin = jest.fn()
let mockFuente = 'LOCAL'
const mockCubre = jest.fn()
/** `loQueVence(...).fin`, el día en que el cobro al vencer cobra; sin otro valor, el mismo que `finDeCobertura`. */
const mockVence = jest.fn()
/** Ola E r4: lo que ella autorizó pagar en el estado común (null = nada; su cálculo se prueba en `planQueManda`). */
const mockObligacion = jest.fn()
/** (B4 P6) Lo que ella paga y hasta cuándo llega lo ya pagado de ESE plan: lo único que «Quitar tarjeta» puede prometer. */
const loPagadoLlega = (id: string, sigueHasta: Date | null, estado = 'AL_DIA') =>
  mockObligacion.mockResolvedValue({ id, sigueHasta, estado })
/** Con qué se leyó el estado común (el candado o la base suelta). */
const mockEstadoLeido = jest.fn()
/** B4 P6: las suscripciones con un periodo pagado y válido que corre hoy (su cálculo se prueba en `planQueManda`). */
const mockPagado = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  pagadoPorAdelantado: (...a: unknown[]) => mockPagado(...a),
  finDeCobertura: (...a: unknown[]) => mockFin(...a),
  loQueVence: async (...a: unknown[]) => ({ alFin: await mockCubre(...a), fin: await mockVence(...a) }),
  estadoDelPlan: async (...a: unknown[]) => {
    mockEstadoLeido(...a)
    return {
      manda: { finDeCobertura: await mockFin(...a), fuente: mockFuente },
      alFin: await mockCubre(...a),
      fin: await mockVence(...a),
      obligacion: (await mockObligacion(...a)) ?? null,
    }
  },
  tomarCandadosDelPlan: jest.fn().mockResolvedValue(true),
}))
const s = {
  setupIntent: jest.fn(),
  pmRetrieve: jest.fn(),
  pmList: jest.fn(),
  detach: jest.fn(),
  subsList: jest.fn(),
  subRetrieve: jest.fn(),
  customer: jest.fn(),
  crearSetupIntent: jest.fn(),
}
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  createPlanSetupIntent: (...a: unknown[]) => s.crearSetupIntent(...a),
  stripe: {
    setupIntents: { retrieve: (...a: unknown[]) => s.setupIntent(...a) },
    paymentMethods: {
      retrieve: (...a: unknown[]) => s.pmRetrieve(...a),
      list: (...a: unknown[]) => s.pmList(...a),
      detach: (...a: unknown[]) => s.detach(...a),
    },
    subscriptions: { list: (...a: unknown[]) => s.subsList(...a), retrieve: (...a: unknown[]) => s.subRetrieve(...a) },
    customers: { retrieve: (...a: unknown[]) => s.customer(...a) },
  },
}))
jest.mock('stripe')
const DEF = {
  schemaVersion: 2,
  planes: [
    { id: 'PRO', displayName: 'Pro', monthly: { grossCents: 58000 }, annual: { grossCents: 580000 }, requiresCard: true, trialDays: 30 },
  ],
}
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaPorNumero: jest.fn(async (number: number) => ({ id: `v${number}`, number, status: 'PUBLISHED', definition: DEF })),
  ofertaVigente: jest.fn(async () => ({ id: 'v9', number: 9, status: 'PUBLISHED', definition: DEF })),
}))
const mockCerrar = jest.fn()
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  cerrarCompraDeApunte: (...a: unknown[]) => mockCerrar(...a),
}))
const mockCancelar = jest.fn()
jest.mock('@/services/launchCampaigns/hybridManagement.service', () => ({
  cancelHybridContract: (...a: unknown[]) => mockCancelar(...a),
}))
const mockGuardarQuienSeQueda = jest.fn()
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  ...jest.requireActual('@/services/dashboard/seatReconciliation.service'),
  guardarQuienSeQueda: (...a: unknown[]) => mockGuardarQuienSeQueda(...a),
}))
const mockCerrarSuscripcion = jest.fn()
jest.mock('@/services/planesLibres/barrido.service', () => ({
  cerrarLaSuscripcion: (...a: unknown[]) => mockCerrarSuscripcion(...a),
}))

import {
  aplicarTarjeta,
  cambiarIntervalo,
  fechaDelCobro,
  prepararTarjeta,
  quitarSiYaNoHayConQueCobrar,
  quitarTarjeta,
} from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { logAction } from '@/services/dashboard/activity-log.service'

const AHORA = new Date('2026-12-20T18:00:00.000Z')
/** El 4 de enero en la Ciudad de México. */
const FIN = new Date('2027-01-04T18:00:00.000Z')
const VENUE = 'cven1'

let venue: { id: string; revisionDeTarjeta: number; timezone: string; status: string }
let apuntes: any[]

const cumple = (a: any, where: any) =>
  Object.entries(where ?? {}).every(([k, v]: [string, any]) =>
    v && typeof v === 'object' && Array.isArray(v.in)
      ? v.in.includes(a[k])
      : v && typeof v === 'object' && 'not' in v
        ? a[k] !== v.not
        : a[k] === v,
  )
const aplicar = (a: any, data: any) => {
  for (const [k, v] of Object.entries(data))
    a[k] = v && typeof v === 'object' && 'increment' in (v as any) ? a[k] + (v as any).increment : v
}
const siDe = (metadata: Record<string, string>, pm = 'pm_nueva') => ({
  id: 'seti_1',
  status: 'succeeded',
  customer: 'cus_1',
  payment_method: pm,
  metadata: { kind: 'COBRO_AL_VENCER', venueId: VENUE, ...metadata },
})
const tarjeta = (id: string, fingerprint: string, last4 = '4242', customer: string | null = 'cus_1') => ({
  id,
  customer,
  card: { fingerprint, brand: 'visa', last4 },
})
const meta = (over: Record<string, string> = {}) => ({
  revisionDeTarjeta: '4',
  planId: 'PRO',
  publicationId: 'pub_m',
  intervalo: 'MONTHLY',
  importeCents: '58000',
  staffId: 'staff_1',
  ...over,
})
const apunte = (over: Record<string, unknown> = {}) => ({
  id: 'cav_1',
  venueId: VENUE,
  estado: 'PENDIENTE',
  planId: 'PRO',
  publicationId: 'pub_m',
  intervalo: 'MONTHLY',
  importeCents: 58000,
  stripePaymentMethodId: 'pm_1',
  tarjetaMarca: 'visa',
  tarjetaUltimos4: '4242',
  setupIntentId: 'seti_0',
  revisionDeTarjeta: 3,
  guardadaPorId: 'staff_1',
  purchaseId: null,
  ofertaNumero: 7,
  revision: 1,
  ...over,
})

beforeEach(() => {
  jest.useFakeTimers({
    now: AHORA,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  })
  mockListos = true
  mockFuente = 'LOCAL'
  venue = { id: VENUE, revisionDeTarjeta: 4, timezone: 'America/Mexico_City', status: 'ACTIVE' }
  apuntes = []
  let n = 0
  // El candado del plan: una transacción a la vez.
  let fila: Promise<unknown> = Promise.resolve()
  prismaMock.$transaction.mockImplementation((cb: (tx: unknown) => Promise<unknown>) => {
    const r = fila.then(() => cb(prismaMock))
    fila = r.catch(() => undefined)
    return r
  })
  prismaMock.venue.findUnique.mockImplementation(async () => ({ ...venue }))
  prismaMock.venue.update.mockImplementation(async ({ data }: any) => {
    aplicar(venue, data)
    return { ...venue }
  })
  prismaMock.cobroAlVencer.findUnique.mockImplementation(
    async ({ where }: any) => apuntes.find(a => a.setupIntentId === where.setupIntentId) ?? null,
  )
  prismaMock.cobroAlVencer.findFirst.mockImplementation(async ({ where }: any) => apuntes.filter(a => cumple(a, where)).at(-1) ?? null)
  prismaMock.cobroAlVencer.create.mockImplementation(async ({ data }: any) => {
    if (apuntes.some(a => a.setupIntentId === data.setupIntentId)) throw Object.assign(new Error('unique'), { code: 'P2002' })
    const a = { id: `cav_n${++n}`, estado: 'PENDIENTE', revision: 1, purchaseId: null, ...data }
    apuntes.push(a)
    return { ...a }
  })
  prismaMock.cobroAlVencer.update.mockImplementation(async ({ where, data }: any) => {
    const a = apuntes.find(x => x.id === where.id)
    aplicar(a, data)
    return { ...a }
  })
  prismaMock.cobroAlVencer.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = apuntes.filter(a => cumple(a, where))
    hit.forEach(a => aplicar(a, data))
    return { count: hit.length }
  })
  prismaMock.activityLog.create.mockResolvedValue({})
  prismaMock.hybridContract.findMany.mockResolvedValue([])
  prismaMock.hybridContract.findFirst.mockResolvedValue(null)
  prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
  prismaMock.contratoLocal.findFirst.mockResolvedValue({ ofertaNumero: 7 })
  prismaMock.planOfferVersion.findFirst.mockResolvedValue({ number: 7, hybridPublicationIds: { PRO: 'pub_m', 'PRO:YEARLY': 'pub_y' } })

  mockFin.mockResolvedValue(FIN)
  mockVence.mockImplementation((...a: unknown[]) => mockFin(...a))
  mockCubre.mockResolvedValue({ fuente: 'LOCAL', tipo: 'PRUEBA', contratoId: 'cl_1', planId: 'PRO' })
  mockObligacion.mockReset()
  mockPagado.mockReset().mockResolvedValue([])
  s.crearSetupIntent.mockResolvedValue('seti_1_secret')
  s.setupIntent.mockResolvedValue(siDe(meta()))
  s.pmRetrieve.mockImplementation(async (id: string) => tarjeta(id, `fp_${id}`))
  s.pmList.mockImplementation(async () => ({ data: [tarjeta('pm_nueva', 'fp_pm_nueva')] }))
  s.detach.mockResolvedValue({})
  s.subsList.mockResolvedValue({ data: [], has_more: false })
  s.customer.mockResolvedValue({ id: 'cus_1', invoice_settings: { default_payment_method: null } })
  mockCerrar.mockReset()
  mockCancelar.mockReset()
})
afterEach(() => jest.useRealTimers())

it('con prueba vigente guarda la tarjeta y crea el apunte con el importe de la publicación', async () => {
  const r = await prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })
  // B2-S2 (Codex d3 plan r2 H4): también cuándo se cobra (el fin de la cadena, el de `fechaDelCobro`), para confirmarlo antes.
  expect(r).toEqual({ clientSecret: 'seti_1_secret', importeCents: 58000, revisionDeTarjeta: 5, seCobraEl: FIN.toISOString() })
  // La publicación es la de la versión del contrato que la cubre (la 7).
  expect(prismaMock.planOfferVersion.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ number: 7 }) }),
  )
  const metadatos = s.crearSetupIntent.mock.calls[0][1]
  expect(s.crearSetupIntent).toHaveBeenCalledWith(VENUE, {
    kind: 'COBRO_AL_VENCER',
    revisionDeTarjeta: '5',
    planId: 'PRO',
    publicationId: 'pub_m',
    intervalo: 'MONTHLY',
    importeCents: '58000',
    staffId: 'staff_1',
    ofertaNumero: '7',
  })
  // La revisión subió (y quedó en la bitácora) ANTES de abrir la ventana del banco.
  expect(prismaMock.activityLog.create.mock.invocationCallOrder[0]).toBeLessThan(s.crearSetupIntent.mock.invocationCallOrder[0])

  s.setupIntent.mockResolvedValue(siDe(metadatos))
  const aplicada = await aplicarTarjeta('seti_1', VENUE)
  expect(aplicada.aplicada).toBe(true)
  expect(aplicada.mensaje).toBe('Listo. Tu tarjeta se cobrará al terminar tu plan, el 4-ene')
  expect(apuntes).toEqual([
    expect.objectContaining({
      estado: 'PENDIENTE',
      planId: 'PRO',
      publicationId: 'pub_m',
      intervalo: 'MONTHLY',
      importeCents: 58000,
      stripePaymentMethodId: 'pm_nueva',
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '4242',
      setupIntentId: 'seti_1',
      revisionDeTarjeta: 5,
      guardadaPorId: 'staff_1',
      // Codex b1e r1 #3: la versión exacta de la oferta, desde que se guarda la tarjeta.
      ofertaNumero: 7,
    }),
  ])
  expect(s.detach).not.toHaveBeenCalled()
})

// B4 P6 (founder, 22-dic): suspendida no se cobra su plan. La tarjeta se guarda igual, sin decir el día de un cobro que no va a pasar.
describe('(B4 P6) con la sucursal suspendida, la tarjeta se guarda sin prometer el día del cobro', () => {
  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])(
    '%s: ni al abrir la ventana ni al confirmarla; el apunte queda igual',
    async status => {
      venue.status = status
      const r = await prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })
      expect(r).toEqual({ clientSecret: 'seti_1_secret', importeCents: 58000, revisionDeTarjeta: 5, seCobraEl: null })

      s.setupIntent.mockResolvedValue(siDe(s.crearSetupIntent.mock.calls[0][1]))
      const aplicada = await aplicarTarjeta('seti_1', VENUE)
      expect(aplicada).toMatchObject({ aplicada: true, mensaje: 'Listo. Tu tarjeta quedó guardada' })
      expect(apuntes).toEqual([
        expect.objectContaining({
          estado: 'PENDIENTE',
          planId: 'PRO',
          publicationId: 'pub_m',
          intervalo: 'MONTHLY',
          importeCents: 58000,
          stripePaymentMethodId: 'pm_nueva',
          revisionDeTarjeta: 5,
        }),
      ])
    },
  )

  it('«Paga 12 meses» tampoco lo dice; reactivada, como siempre', async () => {
    apuntes.push(apunte())
    const cambiar = async () => (await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })).mensaje
    venue.status = 'SUSPENDED'
    expect(await cambiar()).toBe('Listo. Tu tarjeta quedó guardada')
    expect(apuntes[0]).toMatchObject({ intervalo: 'YEARLY', publicationId: 'pub_y', importeCents: 580000 })
    venue.status = 'ACTIVE'
    expect(await cambiar()).toBe('Listo. Tu tarjeta se cobrará al terminar tu plan, el 4-ene')
  })

  it('el estado de la sucursal se lee con la transacción que recibe, no por fuera', async () => {
    const tx = { venue: { findUnique: jest.fn().mockResolvedValue({ status: 'SUSPENDED' }) } }
    expect(await fechaDelCobro(VENUE, AHORA, tx as any)).toBeNull()
    expect(tx.venue.findUnique).toHaveBeenCalledWith({ where: { id: VENUE }, select: { status: true } })
    expect(await fechaDelCobro(VENUE, AHORA)).toEqual(FIN)
  })
})

it('una ventana vieja (revisión 3, la del negocio es 4) no crea apunte y desliga su tarjeta', async () => {
  s.setupIntent.mockResolvedValue(siDe(meta({ revisionDeTarjeta: '3' })))
  const r = await aplicarTarjeta('seti_1')
  expect(r.aplicada).toBe(false)
  expect(r.mensaje).toBe('Esta tarjeta no se guardó: hubo otro cambio después. Revisa tu plan.')
  expect(prismaMock.cobroAlVencer.create).not.toHaveBeenCalled()
  expect(s.detach).toHaveBeenCalledWith('pm_nueva', {}, expect.anything())
})

it('confirmar y el webhook a la vez dejan un solo apunte', async () => {
  const [ruta, webhook] = await Promise.all([aplicarTarjeta('seti_1', VENUE), aplicarTarjeta('seti_1')])
  expect(ruta.aplicada).toBe(true)
  expect(webhook.aplicada).toBe(true)
  expect(ruta.apunte!.id).toBe(webhook.apunte!.id)
  expect(apuntes).toHaveLength(1)
  expect(prismaMock.cobroAlVencer.create).toHaveBeenCalledTimes(1)
  // Repetido después, devuelve lo mismo sin otra transacción.
  const otra = await aplicarTarjeta('seti_1')
  expect(otra.apunte!.id).toBe(ruta.apunte!.id)
  expect(prismaMock.cobroAlVencer.create).toHaveBeenCalledTimes(1)
})

// R3-1 (decisión 3-112): «hasta el X» es el último día con acceso; «se cobra el X», el momento.
it.each([
  ['a las 0:00 del 5', '2027-01-05T06:00:00.000Z', '5-ene'],
  ['el 4 a media tarde', '2027-01-04T21:00:00.000Z', '4-ene'],
])('quitar con PENDIENTE y el fin %s: el cobro dice su momento y «sigue hasta» el último día con acceso', async (_caso, iso, cobro) => {
  const fin = new Date(iso)
  mockFin.mockResolvedValue(fin)
  apuntes.push(apunte())
  loPagadoLlega('cav_1', fin)
  const r = await quitarTarjeta(VENUE, 'staff_1')
  expect(r.mensaje).toBe(`Listo. Ya no se cobrará el ${cobro}. Tu plan sigue hasta el 4-ene`)
})

it('quitar con PENDIENTE: «Listo. Ya no se cobrará el 4-ene. Tu plan sigue hasta el 4-ene»', async () => {
  apuntes.push(apunte())
  loPagadoLlega('cav_1', FIN)
  const r = await quitarTarjeta(VENUE, 'staff_1')
  expect(r.mensaje).toBe('Listo. Ya no se cobrará el 4-ene. Tu plan sigue hasta el 4-ene')
  expect(r.quitada).toBe(true)
  expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'QUITADO', revision: 2 }))
  expect(venue.revisionDeTarjeta).toBe(5)
  // Nadie más la usa: se desliga en Stripe.
  expect(s.detach).toHaveBeenCalledWith('pm_1', {}, expect.anything())
  expect(mockCerrar).not.toHaveBeenCalled()
  expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ action: 'TARJETA_DEL_PLAN_QUITADA', entityId: 'cav_1' }) }),
  )
})

it('quitar con COBRANDO llama cerrarCompraDeApunte con su compra', async () => {
  apuntes.push(apunte({ estado: 'COBRANDO', purchaseId: 'hp_1' }))
  prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'hp_1', cobroAlVencerId: 'cav_1' })
  mockCerrar.mockResolvedValue('CERRADA')
  const r = await quitarTarjeta(VENUE, 'staff_1')
  expect(mockCerrar).toHaveBeenCalledWith(VENUE, 'hp_1', 'staff_1')
  // Su compra se cierra FUERA de la transacción (habla con Stripe).
  expect(mockCerrar.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.activityLog.create.mock.invocationCallOrder[0])
  expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
  expect(apuntes[0].estado).toBe('QUITADO')
  expect(venue.revisionDeTarjeta).toBe(5)
  // El QUITADO que se escribe después del commit también deja bitácora.
  expect(logAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'TARJETA_DEL_PLAN_COMPRA_CERRADA', entityId: 'cav_1', venueId: VENUE, staffId: 'staff_1' }),
  )
})

it('Paga 12 meses con apunte mensual lo cambia a anual en la misma fila', async () => {
  apuntes.push(apunte())
  const r = await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })
  expect(apuntes).toHaveLength(1)
  expect(apuntes[0]).toEqual(
    expect.objectContaining({
      id: 'cav_1',
      estado: 'PENDIENTE',
      intervalo: 'YEARLY',
      publicationId: 'pub_y',
      importeCents: 580000,
      revision: 2,
      stripePaymentMethodId: 'pm_1',
      setupIntentId: 'seti_0',
    }),
  )
  expect(r.apunte.id).toBe('cav_1')
  // La lista anual sale de la MISMA versión que guardó el apunte (Codex b1e r1 #3).
  expect(prismaMock.planOfferVersion.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ number: 7 }) }),
  )
  expect(venue.revisionDeTarjeta).toBe(5)
  expect(prismaMock.cobroAlVencer.create).not.toHaveBeenCalled()
})

// Ola r6 (C, Codex b1e r4 #3): la confirmación de «Paga 12 meses» lleva el apunte y la revisión que vio la dueña; si ya no es ése, 409.
describe('(ola r6, C) «Paga 12 meses» con una confirmación vieja', () => {
  it('otro apunte (guardó otra tarjeta u otro plan en otra pestaña): 409 CONFIRMACION_VIEJA y no cambia nada', async () => {
    apuntes.push(apunte({ id: 'cav_2', planId: 'PREMIUM', publicationId: 'pub_p', importeCents: 99000 }))
    await expect(cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFIRMACION_VIEJA',
    })
    expect(apuntes[0]).toEqual(expect.objectContaining({ id: 'cav_2', intervalo: 'MONTHLY', importeCents: 99000, revision: 1 }))
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
    expect(venue.revisionDeTarjeta).toBe(4)
  })

  it('el mismo apunte con otra revisión: 409 y no cambia nada', async () => {
    apuntes.push(apunte({ revision: 3 }))
    await expect(cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 2 })).rejects.toMatchObject({
      code: 'CONFIRMACION_VIEJA',
    })
    expect(apuntes[0]).toEqual(expect.objectContaining({ intervalo: 'MONTHLY', revision: 3 }))
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: el mismo apunte ya en ese intervalo (doble clic) contesta «Listo» sin cambiar nada', async () => {
    apuntes.push(apunte({ intervalo: 'YEARLY', revision: 2 }))
    const r = await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })
    expect(r.apunte).toEqual(expect.objectContaining({ id: 'cav_1', revision: 2 }))
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
  })
})

it('quitar sin apunte sube la revisión: la ventana vieja confirmada después no crea apunte', async () => {
  const r = await quitarTarjeta(VENUE, 'staff_1')
  expect(r.mensaje).toBe('Listo. No tienes una tarjeta guardada')
  // Codex b2-s1 r2 #3: `quitada` dice si de verdad se dejó de cobrar algo.
  expect(r.quitada).toBe(false)
  expect(venue.revisionDeTarjeta).toBe(5)
  // La ventana que se abrió con la revisión 4 termina después.
  const tarde = await aplicarTarjeta('seti_1', VENUE)
  expect(tarde.aplicada).toBe(false)
  expect(apuntes).toEqual([])
  expect(s.detach).toHaveBeenCalledWith('pm_nueva', {}, expect.anything())
})

it('tarjeta con la misma huella que una ya guardada: el webhook desliga la nueva y el apunte queda con la que sigue ligada', async () => {
  // `payment_method.attached` ya desligó la nueva (sin cliente); la que sigue ligada tiene la misma huella.
  s.pmRetrieve.mockImplementation(async (id: string) => tarjeta(id, 'fp_1', '1111', id === 'pm_nueva' ? null : 'cus_1'))
  s.pmList.mockResolvedValue({ data: [tarjeta('pm_vieja', 'fp_1', '1111')] })
  const r = await aplicarTarjeta('seti_1', VENUE)
  expect(r.aplicada).toBe(true)
  expect(apuntes[0]).toEqual(expect.objectContaining({ stripePaymentMethodId: 'pm_vieja', tarjetaUltimos4: '1111' }))
  expect(s.detach).not.toHaveBeenCalled()

  // Sin ninguna ligada (ni la nueva ni otra con su huella): no se guarda.
  apuntes.length = 0
  s.setupIntent.mockResolvedValue({ ...siDe(meta()), id: 'seti_2' })
  s.pmList.mockResolvedValue({ data: [] })
  const sinTarjeta = await aplicarTarjeta('seti_2', VENUE)
  expect(sinTarjeta).toEqual({ aplicada: false, mensaje: 'Tu tarjeta no quedó guardada. Inténtalo otra vez' })
  expect(apuntes).toEqual([])
})

it('con prueba de BASICO_2, preparar la tarjeta para PRO: 409 CAMBIO_SE_COBRA_HOY', async () => {
  mockCubre.mockResolvedValue({ fuente: 'LOCAL', tipo: 'PRUEBA', contratoId: 'cl_1', planId: 'BASICO_2' })
  await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
    statusCode: 409,
    code: 'CAMBIO_SE_COBRA_HOY',
    message: expect.stringContaining('Cámbialo desde Tu plan: se cobra hoy'),
  })
  expect(venue.revisionDeTarjeta).toBe(4)
  expect(s.crearSetupIntent).not.toHaveBeenCalled()
})

describe('E4 · lo que se niega antes de abrir la ventana', () => {
  it('sin cobertura: 409 SIN_COBERTURA; con la tarjeta ya viva: 409 TARJETA_VIVA; apagado: 409 PLANES_LIBRES_APAGADO', async () => {
    mockFin.mockResolvedValueOnce(null)
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      code: 'SIN_COBERTURA',
    })
    prismaMock.hybridContract.findMany.mockResolvedValueOnce([{ stripeSubscriptionId: 'sub_1' }])
    s.subRetrieve.mockResolvedValueOnce({ id: 'sub_1', status: 'active' })
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      code: 'TARJETA_VIVA',
    })
    mockListos = false
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      code: 'PLANES_LIBRES_APAGADO',
    })
    expect(venue.revisionDeTarjeta).toBe(4)
    expect(s.crearSetupIntent).not.toHaveBeenCalled()
  })

  // B4 P6: quien trae un plan de hoy (cortesía o pagado) no lo tiene «sin cubrir»: sigue, y esta tarjeta no le sirve de nada.
  it.each([
    ['se le acabó un plan nuevo: el texto de siempre', 'LOCAL', null, 'Tu plan ya no está cubierto. Págalo desde Tu plan: se cobra hoy.'],
    [
      'trae un plan de hoy',
      'CLASICO',
      null,
      'Tu plan de hoy sigue y esta tarjeta no le hace falta. Si quieres otro plan, escríbenos y hacemos el cambio contigo; no se cobró nada.',
    ],
    [
      'trae un plan de hoy y se le acabó uno nuevo',
      'CLASICO',
      new Date(AHORA.getTime() - 60_000),
      'Tu plan de hoy sigue y esta tarjeta no le hace falta. Si quieres otro plan, escríbenos y hacemos el cambio contigo; no se cobró nada.',
    ],
  ])('(B4 P6) %s', async (_caso, fuente, fin, message) => {
    mockFuente = fuente
    mockFin.mockResolvedValue(fin)
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'SIN_COBERTURA',
      message,
    })
    expect(venue.revisionDeTarjeta).toBe(4)
    expect(s.crearSetupIntent).not.toHaveBeenCalled()
  })

  it('(B4 P6) con un plan de hoy encima del suyo, que sigue cubierto: la tarjeta se guarda para el suyo, como siempre', async () => {
    mockFuente = 'CLASICO'
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })).resolves.toMatchObject({ importeCents: 58000 })
  })

  it('el SetupIntent de otro negocio o de otro uso no se aplica por la ruta', async () => {
    s.setupIntent.mockResolvedValue(siDe(meta()))
    await expect(aplicarTarjeta('seti_1', 'cotro')).rejects.toMatchObject({ statusCode: 404 })
    s.setupIntent.mockResolvedValue({ ...siDe(meta()), metadata: { venueId: VENUE, purpose: 'plan_pro_onboarding' } })
    await expect(aplicarTarjeta('seti_1', VENUE)).rejects.toMatchObject({ statusCode: 404 })
    expect(apuntes).toEqual([])
  })

  it('(R3-1) lo pagado que termina a las 0:00 del 5: «Tu plan sigue hasta el 4-ene»', async () => {
    const fin = new Date('2027-01-05T06:00:00.000Z')
    prismaMock.hybridContract.findFirst.mockResolvedValue({
      id: 'hc_1',
      revision: 3,
      purchaseId: 'hp_1',
      stripeSubscriptionId: 'sub_1',
      paidThrough: fin,
    } as any)
    mockPagado.mockResolvedValue([{ planId: 'PRO', stripeSubscriptionId: 'sub_1', hasta: fin }])
    mockCancelar.mockResolvedValue({ contractId: 'hc_1', revision: 4, cancelAt: fin.toISOString() })
    loPagadoLlega('hc_1', fin)
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. Tu tarjeta ya no se cobrará. Tu plan sigue hasta el 4-ene')
  })

  it('quitar con un periodo pagado y sin apunte cancela al fin, como hoy (E9: ANTES del fin sigue por `cancelHybridContract`)', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({
      id: 'hc_1',
      revision: 3,
      purchaseId: 'hp_1',
      stripeSubscriptionId: 'sub_1',
      paidThrough: FIN,
    } as any)
    mockPagado.mockResolvedValue([{ planId: 'PRO', stripeSubscriptionId: 'sub_1', hasta: FIN }])
    mockCancelar.mockResolvedValue({ contractId: 'hc_1', revision: 4, cancelAt: FIN.toISOString() })
    loPagadoLlega('hc_1', FIN)
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(mockCancelar).toHaveBeenCalledWith(VENUE, 'hc_1', 'staff_1', { expectedRevision: 3 })
    expect(r.mensaje).toBe('Listo. Tu tarjeta ya no se cobrará. Tu plan sigue hasta el 4-ene')
    expect(r.quitada).toBe(true)
    expect(venue.revisionDeTarjeta).toBe(5)
    expect(mockCerrarSuscripcion).not.toHaveBeenCalled()
    // Dirección b2-s2 r3 (Codex r6): con «quién se queda», con cuántos pagos llevaba el negocio al elegir.
    mockGuardarQuienSeQueda.mockReset().mockResolvedValue(undefined)
    prismaMock.contratoLocal.count.mockResolvedValue(0)
    prismaMock.$queryRaw.mockImplementation((async (sql: any) =>
      (Array.isArray(sql) ? sql.join('?') : String(sql)).includes('"HybridPaymentPeriod"') ? [{ n: 2 }] : []) as any)
    await quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_dueña'] })
    expect(mockGuardarQuienSeQueda).toHaveBeenCalledWith(expect.anything(), VENUE, ['sv_dueña'], expect.any(Date), 2)
  })
})

// E9 ronda 2 (spec ~328): «Quitar tarjeta» en los 3 días tras el rechazo de la renovación de un plan v2. `cancelHybridContract` no la
// cubre (HYBRID_RENEWAL_PENDING): se cierra como en el corte del barrido, y el plan sigue hasta el fin de la gracia.
describe('E9 · quitar la tarjeta en los 3 días de una suscripción v2', () => {
  const CONTRATO = { id: 'hc_1', revision: 3, purchaseId: 'hp_1', stripeSubscriptionId: 'sub_1', paidThrough: FIN }
  beforeEach(() => {
    // El periodo terminó el 4-ene y hoy es 5-ene: sus 3 días.
    jest.setSystemTime(new Date('2027-01-05T18:00:00.000Z'))
    prismaMock.hybridContract.findFirst.mockResolvedValue(CONTRATO as any)
    mockCerrarSuscripcion.mockReset()
  })
  const suscripcion = { id: 'hc_1', purchaseId: 'hp_1', stripeSubscriptionId: 'sub_1' }

  it('sin pagar: anula la factura y cancela la suscripción como el corte; sin prometer fecha; nunca `cancelHybridContract`', async () => {
    mockCerrarSuscripcion.mockResolvedValue('CANCELADA')
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(mockCerrarSuscripcion).toHaveBeenCalledWith(VENUE, expect.objectContaining(suscripcion))
    expect(mockCancelar).not.toHaveBeenCalled()
    expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
    expect(venue.revisionDeTarjeta).toBe(5)
    // El camino se eligió y quedó en la bitácora DENTRO del candado; Stripe, después.
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'TARJETA_DEL_PLAN_QUITADA',
          data: expect.objectContaining({ camino: 'CONTRATO_EN_GRACIA', contratoId: 'hc_1', purchaseId: 'hp_1' }),
        }),
      }),
    )
    expect(mockCerrarSuscripcion.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.activityLog.create.mock.invocationCallOrder[0])
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'TARJETA_DEL_PLAN_SUSCRIPCION_CANCELADA', entity: 'HybridContract', entityId: 'hc_1' }),
    )
  })

  it('Codex b2-s2 r1 #2: ya cortada (su CANCEL_AT_CUT hecho), un segundo toque no la vuelve a cortar ni guarda otra selección', async () => {
    mockGuardarQuienSeQueda.mockReset().mockResolvedValue(undefined)
    mockCerrarSuscripcion.mockResolvedValue('CANCELADA')
    let cortada = false
    // Como la base: sin el contrato cuya compra ya trae su corte observado.
    prismaMock.hybridContract.findFirst.mockImplementation((async ({ where }: any) =>
      cortada && where?.purchase?.operations?.none?.step === 'CANCEL_AT_CUT' ? null : CONTRATO) as any)
    await quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'hc_1', revision: 3, keepStaffVenueIds: ['sv_dueña'] })
    cortada = true
    // La pestaña vieja repite la misma confirmación: la obligación ya no existe.
    await expect(
      quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'hc_1', revision: 3, keepStaffVenueIds: ['sv_ana'] }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFIRMACION_VIEJA' })
    // Sin confirmación (apps viejas): nada que quitar.
    expect((await quitarTarjeta(VENUE, 'staff_1')).quitada).toBe(false)
    expect(mockCerrarSuscripcion).toHaveBeenCalledTimes(1)
    expect(mockGuardarQuienSeQueda).toHaveBeenCalledTimes(1)
  })

  it('dirección b2-s2 r3: la selección queda ligada a cuántos pagos llevaba el negocio al elegir, sin deshacer', async () => {
    mockGuardarQuienSeQueda.mockReset().mockResolvedValue(undefined)
    prismaMock.contratoLocal.count.mockResolvedValue(0)
    prismaMock.$queryRaw.mockImplementation((async (sql: any) =>
      (Array.isArray(sql) ? sql.join('?') : String(sql)).includes('"HybridPaymentPeriod"') ? [{ n: 2 }] : []) as any)
    mockCerrarSuscripcion.mockResolvedValue('CANCELADA')
    await quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_dueña'] })
    expect(mockGuardarQuienSeQueda).toHaveBeenCalledWith(expect.anything(), VENUE, ['sv_dueña'], expect.any(Date), 2)
  })

  it('dirección b2-s2 r3: la renovación ya estaba pagada, el cobro está en proceso o Stripe falla: no se deshace nada (el recorte la ignora si hubo otro periodo pagado) y el error sigue', async () => {
    mockGuardarQuienSeQueda.mockReset().mockResolvedValue(undefined)
    mockCerrarSuscripcion.mockResolvedValue('ENTREGADA')
    expect((await quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_dueña'] })).quitada).toBe(false)
    mockCerrarSuscripcion.mockResolvedValue('EN_PROCESO')
    await expect(quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_dueña'] })).rejects.toMatchObject({ code: 'COBRO_EN_CURSO' })
    mockCerrarSuscripcion.mockRejectedValue(Object.assign(new Error('no cuadra'), { code: 'HYBRID_DELIVERY_UNVERIFIED' }))
    await expect(quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_dueña'] })).rejects.toMatchObject({
      code: 'HYBRID_DELIVERY_UNVERIFIED',
    })
    // Una escritura por toque, la de la transacción; ninguna después.
    expect(mockGuardarQuienSeQueda).toHaveBeenCalledTimes(3)
  })

  it('la renovación ya estaba pagada: se entrega como en el barrido y el plan sigue (texto de E4)', async () => {
    mockCerrarSuscripcion.mockResolvedValue('ENTREGADA')
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Tu tarjeta ya se había cobrado y tu plan sigue. Si no quieres que se renueve, toca «Quitar tarjeta» otra vez')
    // Codex b2-s1 r2 #3: `quitada` dice si de verdad se dejó de cobrar algo.
    expect(r.quitada).toBe(false)
    expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'TARJETA_DEL_PLAN_SUSCRIPCION_CANCELADA' }))
  })

  it('el cobro está en proceso en Stripe: 409 COBRO_EN_CURSO «Estamos cobrando tu plan…», sin cancelar nada', async () => {
    mockCerrarSuscripcion.mockResolvedValue('EN_PROCESO')
    await expect(quitarTarjeta(VENUE, 'staff_1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'COBRO_EN_CURSO',
      message: 'Estamos cobrando tu plan: espera un momento y vuelve a intentarlo.',
    })
    expect(mockCancelar).not.toHaveBeenCalled()
  })

  it('una renovación pagada que no se puede entregar: el error sigue (el caso de dinero lo abre el cierre del barrido)', async () => {
    mockCerrarSuscripcion.mockRejectedValue(Object.assign(new Error('no cuadra'), { code: 'HYBRID_DELIVERY_UNVERIFIED' }))
    await expect(quitarTarjeta(VENUE, 'staff_1')).rejects.toMatchObject({ code: 'HYBRID_DELIVERY_UNVERIFIED' })
  })
})

// B4 P6: qué se hace con la suscripción lo decide si HOY corre un periodo pagado de ella, nunca `paidThrough` (se queda adelante cuando se
// devuelve la renovación). Y con otra compra a medias no se quita nada: esa compra la cobraría igual.
describe('(B4 P6) «Quitar tarjeta» de una suscripción: la decide su periodo, y antes se resuelve la compra a medias', () => {
  const SU_MES = { planId: 'PRO', stripeSubscriptionId: 'sub_1', hasta: FIN }
  const suscripcion = { id: 'hc_1', purchaseId: 'hp_1', stripeSubscriptionId: 'sub_1' }
  beforeEach(() => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ ...suscripcion, revision: 3, paidThrough: FIN } as any)
    mockCancelar.mockResolvedValue({ contractId: 'hc_1', revision: 4, cancelAt: FIN.toISOString() })
    mockCerrarSuscripcion.mockReset().mockResolvedValue('CANCELADA')
  })

  it('hoy no corre ningún periodo pagado de ESA suscripción (se le devolvió): se cancela ya, aunque `paidThrough` siga adelante', async () => {
    mockPagado.mockResolvedValue([{ ...SU_MES, stripeSubscriptionId: 'sub_otra' }])
    expect((await quitarTarjeta(VENUE, 'staff_1')).quitada).toBe(true)
    expect(mockCerrarSuscripcion).toHaveBeenCalledWith(VENUE, expect.objectContaining(suscripcion))
    expect(mockCancelar).not.toHaveBeenCalled()
    // Leído dentro del candado.
    expect(mockPagado).toHaveBeenCalledWith(VENUE, AHORA, prismaMock)
  })

  it.each([
    ['con su mes corriendo', [SU_MES]],
    ['en sus 3 días', []],
  ])('%s y otra compra a medias: 409 «Resuelve primero la compra pendiente.» y no se quita nada', async (_, corre) => {
    mockPagado.mockResolvedValue(corre)
    // La compra de un apunte (`abierta`) no es ésta: la suya no se cuenta.
    prismaMock.hybridPurchase.findFirst.mockImplementation((async ({ where }: any) =>
      !where.cobroAlVencerId && where.id?.not === 'hp_1' ? { id: 'hp_anual' } : null) as any)
    for (const confirmacion of [{}, { obligacionId: 'hc_1', revision: 3 }])
      await expect(quitarTarjeta(VENUE, 'staff_1', confirmacion)).rejects.toMatchObject({
        statusCode: 409,
        code: 'HYBRID_PROVIDER_UNKNOWN',
        message: 'Resuelve primero la compra pendiente.',
      })
    expect(mockCancelar).not.toHaveBeenCalled()
    expect(mockCerrarSuscripcion).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
})

describe('E4 · ronda 1 de arreglos', () => {
  /** En sus 3 días: el plan terminó el 4-ene y hoy es 5-ene. */
  const enLaGracia = () => jest.setSystemTime(new Date('2027-01-05T18:00:00.000Z'))

  it('quitar en los 3 días con un FALLO cuya compra ya venció: la cierra, sin prometer fecha, QUITADO y desliga', async () => {
    enLaGracia()
    apuntes.push(apunte({ estado: 'FALLO', purchaseId: 'hp_9' }))
    // La factura de 23 h venció: su compra está EXPIRED (no sale en las compras abiertas). Se aceptó al terminar ESTE ciclo.
    // La compra abierta (ninguna) y, en esDeEsteCiclo, la compra del FALLO (con su negocio).
    prismaMock.hybridPurchase.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ acceptedAt: new Date(FIN.getTime() + 5 * 60_000) } as any)
    mockCerrar.mockResolvedValue('CERRADA')
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(mockCerrar).toHaveBeenCalledWith(VENUE, 'hp_9', 'staff_1')
    expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
    expect(apuntes[0].estado).toBe('QUITADO')
    expect(s.detach).toHaveBeenCalledWith('pm_1', {}, expect.anything())
  })

  it('quitar en los 3 días con un REVISAR: ninguna fecha, ni la que ya pasó', async () => {
    enLaGracia()
    apuntes.push(apunte({ estado: 'REVISAR' }))
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
    expect(apuntes[0].estado).toBe('QUITADO')
  })

  it('otra tarjeta reemplaza la viva: la reemplazada se desliga si nadie la usa', async () => {
    apuntes.push(apunte())
    const r = await aplicarTarjeta('seti_1', VENUE)
    expect(r.aplicada).toBe(true)
    expect(apuntes.map(a => [a.stripePaymentMethodId, a.estado])).toEqual([
      ['pm_1', 'REEMPLAZADO'],
      ['pm_nueva', 'PENDIENTE'],
    ])
    expect(s.detach).toHaveBeenCalledWith('pm_1', {}, expect.anything())
    expect(s.detach).not.toHaveBeenCalledWith('pm_nueva', expect.anything(), expect.anything())
  })

  it('confirmar otra vez una tarjeta que ya fue reemplazada: aplicada false', async () => {
    apuntes.push(apunte({ setupIntentId: 'seti_1', estado: 'REEMPLAZADO' }))
    const r = await aplicarTarjeta('seti_1', VENUE)
    expect(r.aplicada).toBe(false)
    expect(prismaMock.cobroAlVencer.create).not.toHaveBeenCalled()
  })

  it('una suscripción viva cobra con la tarjeta: quitar no la desliga', async () => {
    apuntes.push(apunte())
    loPagadoLlega('cav_1', FIN)
    s.subsList.mockResolvedValue({ data: [{ id: 'sub_1', status: 'active', default_payment_method: 'pm_1' }], has_more: false })
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. Ya no se cobrará el 4-ene. Tu plan sigue hasta el 4-ene')
    expect(apuntes[0].estado).toBe('QUITADO')
    expect(s.detach).not.toHaveBeenCalled()
  })

  // hz:126035cb:D16: borrada, Stripe conserva su id en la suscripción y la contesta con `customer: null`; cobra con la predeterminada.
  it.each([
    ['borrada: la que paga es la predeterminada, y no se suelta', null, false],
    ['ligada: la predeterminada no la paga, y se suelta', 'cus_1', true],
  ])('la suscripción viva trae su propia tarjeta %s', async (_, customer, seSuelta) => {
    apuntes.push(apunte())
    s.customer.mockResolvedValue({ id: 'cus_1', invoice_settings: { default_payment_method: 'pm_1' } })
    s.subsList.mockImplementation(async (q: { expand?: string[] }) => ({
      data: [
        {
          id: 'sub_1',
          status: 'active',
          default_payment_method: q.expand?.includes('data.default_payment_method')
            ? tarjeta('pm_suya', 'fp_suya', '1111', customer)
            : 'pm_suya',
        },
      ],
      has_more: false,
    }))
    await quitarTarjeta(VENUE, 'staff_1')
    expect(apuntes[0].estado).toBe('QUITADO')
    expect(s.detach.mock.calls.map(c => c[0])).toEqual(seSuelta ? ['pm_1'] : [])
  })
})

describe('la dueña borró una tarjeta en «Métodos de pago» (hz:126035cb:D16)', () => {
  const borradas = (...ids: string[]) => {
    s.pmRetrieve.mockImplementation(async (id: string) => tarjeta(id, 'fp_guardada', '4242', ids.includes(id) ? null : 'cus_1'))
    s.pmList.mockImplementation(async () => ({
      data: [tarjeta('pm_1', 'fp_guardada'), tarjeta('pm_copia', 'fp_guardada'), tarjeta('pm_otra', 'fp_otra', '1111')].filter(
        p => !ids.includes(p.id),
      ),
    }))
  }

  it('era la última con la que se cobraría la guardada: es lo mismo que «Quitar tarjeta»', async () => {
    apuntes.push(apunte())
    borradas('pm_1', 'pm_copia')
    await quitarSiYaNoHayConQueCobrar(VENUE, 'staff_1', 'cus_1')
    expect(apuntes[0]).toMatchObject({ estado: 'QUITADO', revision: 2 })
    expect(venue.revisionDeTarjeta).toBe(5)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'TARJETA_DEL_PLAN_QUITADA', staffId: 'staff_1', entityId: 'cav_1' }),
    })
  })

  it('queda otra copia de la misma tarjeta, o borró otra: se sigue cobrando y no se toca nada', async () => {
    apuntes.push(apunte())
    borradas('pm_1')
    await quitarSiYaNoHayConQueCobrar(VENUE, 'staff_1', 'cus_1')
    borradas('pm_otra')
    await quitarSiYaNoHayConQueCobrar(VENUE, 'staff_1', 'cus_1')
    expect(apuntes[0]).toMatchObject({ estado: 'PENDIENTE', revision: 1 })
    expect(venue.revisionDeTarjeta).toBe(4)
  })

  it('sin una guardada pendiente, o ya cobrándose, ni le pregunta a Stripe', async () => {
    apuntes.push(apunte({ estado: 'COBRANDO', purchaseId: 'hp_1' }))
    await quitarSiYaNoHayConQueCobrar(VENUE, 'staff_1', 'cus_1')
    expect(s.pmRetrieve).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(apuntes[0].estado).toBe('COBRANDO')
  })

  it('el cobro del día le ganó: no quita ni cierra la compra que ya empezó', async () => {
    apuntes.push(apunte())
    // Lo leído es una foto, como en la base: lo que cambie después no la toca.
    prismaMock.cobroAlVencer.findFirst.mockResolvedValueOnce({ ...apuntes[0] })
    s.pmList.mockImplementation(async () => {
      Object.assign(apuntes[0], { estado: 'COBRANDO', purchaseId: 'hp_1', revision: 2 })
      return { data: [] }
    })
    await expect(quitarSiYaNoHayConQueCobrar(VENUE, 'staff_1', 'cus_1')).rejects.toMatchObject({ code: 'CONFIRMACION_VIEJA' })
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(apuntes[0].estado).toBe('COBRANDO')
  })
})

// Codex b1e r1 #3: la versión 9 sólo cambió el precio anual y reusó la publicación mensual. Quien guardó su tarjeta con la 7 paga el
// anual de la 7, nunca el de «cualquier versión que liste su mensual».
describe('Codex b1e r1 #3 · «Paga 12 meses» con la versión exacta del apunte', () => {
  afterEach(() =>
    jest
      .requireMock('@/services/billing/planOffer')
      .ofertaPorNumero.mockImplementation(async (number: number) => ({ id: `v${number}`, number, status: 'PUBLISHED', definition: DEF })),
  )
  it('la 9 reusa la mensual con otro anual: el apunte de la 7 queda con el anual de la 7', async () => {
    const { ofertaPorNumero } = jest.requireMock('@/services/billing/planOffer')
    const DEF9 = { ...DEF, planes: [{ ...DEF.planes[0], annual: { grossCents: 600000 } }] }
    ofertaPorNumero.mockImplementation(async (number: number) => ({
      id: `v${number}`,
      number,
      status: 'PUBLISHED',
      definition: number === 9 ? DEF9 : DEF,
    }))
    prismaMock.planOfferVersion.findFirst.mockImplementation(async ({ where }: any) =>
      where.number === 7
        ? { number: 7, hybridPublicationIds: { PRO: 'pub_m', 'PRO:YEARLY': 'pub_y' } }
        : { number: 9, hybridPublicationIds: { PRO: 'pub_m', 'PRO:YEARLY': 'pub_y9' } },
    )
    apuntes.push(apunte())
    await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ publicationId: 'pub_y', importeCents: 580000, ofertaNumero: 7 }))
  })
})

// Codex b1e r1 #8: una cortesía hasta el 4-ene y un prepago ya pagado desde el 6-ene (en su gracia) hasta el 6-feb: el cobro espera al
// fin de la cadena (`loQueVence(...).fin`) y lo que se le dice a la dueña es esa misma fecha.
describe('Codex b1e r1 #8 · la fecha del mensaje es la del cobro', () => {
  const FIN_DE_LA_CADENA = new Date('2027-02-06T18:00:00.000Z')
  beforeEach(() => mockVence.mockResolvedValue(FIN_DE_LA_CADENA))

  it('guardar la tarjeta: «se cobrará … el 6-feb», no el 4-ene', async () => {
    const aplicada = await aplicarTarjeta('seti_1', VENUE)
    expect(aplicada.mensaje).toBe('Listo. Tu tarjeta se cobrará al terminar tu plan, el 6-feb')
  })

  it('«Paga 12 meses» (y el mismo intervalo): la misma fecha', async () => {
    apuntes.push(apunte())
    expect((await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })).mensaje).toBe(
      'Listo. Tu tarjeta se cobrará al terminar tu plan, el 6-feb',
    )
    expect((await cambiarIntervalo(VENUE, 'staff_1', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 1 })).mensaje).toBe(
      'Listo. Tu tarjeta se cobrará al terminar tu plan, el 6-feb',
    )
  })
})

// Revisión de la ola r1, M4: «Quitar tarjeta» dice y decide con la fecha del cobro (el fin de la cadena), no con el del primer tramo.
describe('M4 · «Quitar tarjeta» con una cadena: la fecha del cobro', () => {
  const FIN_DE_LA_CADENA = new Date('2027-02-06T18:00:00.000Z')
  beforeEach(() => {
    mockVence.mockResolvedValue(FIN_DE_LA_CADENA)
    loPagadoLlega('cav_1', FIN_DE_LA_CADENA)
  })

  it('antes del fin: «Ya no se cobrará el 6-feb. Tu plan sigue hasta el 6-feb»', async () => {
    apuntes.push(apunte())
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. Ya no se cobrará el 6-feb. Tu plan sigue hasta el 6-feb')
    expect(apuntes[0].estado).toBe('QUITADO')
  })

  it('en el hueco entre tramos (pasó el primero, sigue el prepago): no está en la gracia; la misma fecha', async () => {
    jest.setSystemTime(new Date('2027-01-05T18:00:00.000Z'))
    apuntes.push(apunte())
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. Ya no se cobrará el 6-feb. Tu plan sigue hasta el 6-feb')
  })

  it('pasado el fin de la cadena y todavía PENDIENTE (nadie intentó el cobro): «Ya no se cobrará tu plan», sin fecha', async () => {
    jest.setSystemTime(new Date('2027-02-07T18:00:00.000Z'))
    apuntes.push(apunte())
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(r.mensaje).toBe('Listo. Ya no se cobrará tu plan')
  })
})

// B4 P6 (T5): «Quitar tarjeta» no promete la fecha de otro plan ni la de sus 3 días; eso ya lo dice «Tu plan».
describe('(B4 P6) «Quitar tarjeta» sólo dice hasta cuándo llega lo pagado de ESE plan', () => {
  const CONTRATO = { id: 'hc_1', revision: 3, purchaseId: 'hp_1', stripeSubscriptionId: 'sub_1', paidThrough: FIN }
  const mensaje = async () => (await quitarTarjeta(VENUE, 'staff_1')).mensaje

  it('tarjeta guardada con otro plan al final de la cobertura (una cortesía): «Ya no se cobrará tu plan»', async () => {
    apuntes.push(apunte())
    loPagadoLlega('cav_1', null)
    expect(await mensaje()).toBe('Listo. Ya no se cobrará tu plan')
  })

  it('tarjeta guardada que no es lo que hoy se cobra: la fecha de la otra no se le presta', async () => {
    apuntes.push(apunte())
    loPagadoLlega('hc_1', FIN)
    expect(await mensaje()).toBe('Listo. Ya no se cobrará tu plan')
  })

  it('suscripción que se detiene al terminar: la fecha de lo pagado; sin ella, «Ya no se cobrará tu plan»', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue(CONTRATO as any)
    mockPagado.mockResolvedValue([{ planId: 'PRO', stripeSubscriptionId: 'sub_1', hasta: FIN }])
    // Stripe la detiene más adelante: esa fecha no se promete.
    mockCancelar.mockResolvedValue({ contractId: 'hc_1', revision: 4, cancelAt: '2027-02-04T18:00:00.000Z' })
    loPagadoLlega('hc_1', FIN)
    expect(await mensaje()).toBe('Listo. Tu tarjeta ya no se cobrará. Tu plan sigue hasta el 4-ene')
    loPagadoLlega('hc_1', null)
    expect(await mensaje()).toBe('Listo. Ya no se cobrará tu plan')
  })

  it('suscripción que se cierra ya (se le devolvió el mes): ningún cobro falló, «Ya no se cobrará tu plan», aunque una cortesía siga', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue(CONTRATO as any)
    mockCerrarSuscripcion.mockReset().mockResolvedValue('CANCELADA')
    loPagadoLlega('hc_1', null)
    expect(await mensaje()).toBe('Listo. Ya no se cobrará tu plan')
  })

  it.each([
    ['su renovación rechazada', 'hc_1', 'FALLO'],
    ['su renovación todavía cobrándose', 'hc_1', 'COBRANDO'],
    ['al corriente otra cosa, no ella', 'cav_1', 'AL_DIA'],
  ])('suscripción que se cierra ya, con %s: «No volveremos a intentar el cobro»', async (_, id, estado) => {
    prismaMock.hybridContract.findFirst.mockResolvedValue(CONTRATO as any)
    mockCerrarSuscripcion.mockReset().mockResolvedValue('CANCELADA')
    loPagadoLlega(id, null, estado)
    expect(await mensaje()).toBe('Listo. No volveremos a intentar el cobro')
  })

  it('sin nada que quitar en sus 3 días: tampoco promete nada', async () => {
    jest.setSystemTime(new Date('2027-01-05T18:00:00.000Z'))
    expect(await quitarTarjeta(VENUE, 'staff_1')).toEqual({ mensaje: 'Listo. No tienes una tarjeta guardada', quitada: false })
  })

  it('la fecha se lee UNA vez, con el candado y antes de quitar el apunte', async () => {
    apuntes.push(apunte())
    loPagadoLlega('cav_1', FIN)
    mockEstadoLeido.mockClear()
    await quitarTarjeta(VENUE, 'staff_1')
    expect(mockEstadoLeido.mock.calls).toEqual([[VENUE, AHORA, prismaMock]])
    expect(mockEstadoLeido.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.cobroAlVencer.update.mock.invocationCallOrder.at(-1)!)
  })
})

// Codex b1e r1 #2: «Quitar tarjeta» sólo cierra el FALLO de ESTE ciclo (el mismo criterio que «Pagar ahora» y «Tu plan»).
describe('Codex b1e r1 #2 · quitar con un FALLO de otro ciclo o sin compra', () => {
  const CONTRATO = { id: 'hc_1', revision: 3, purchaseId: 'hp_1', stripeSubscriptionId: 'sub_1', paidThrough: FIN }
  beforeEach(() => {
    jest.setSystemTime(new Date('2027-01-05T18:00:00.000Z'))
    mockCerrarSuscripcion.mockReset()
  })

  it('un FALLO de hace meses (su compra se aceptó antes de este fin) no gana: se cierra la suscripción viva del plan de hoy', async () => {
    // Rechazado en octubre; después contrató otro plan con tarjeta y su renovación del 4-ene no se cobró.
    apuntes.push(apunte({ estado: 'FALLO', purchaseId: 'hp_viejo' }))
    // La suya, ya cerrada; ninguna otra a medias.
    prismaMock.hybridPurchase.findFirst.mockImplementation((async ({ where }: any) =>
      where.id === 'hp_viejo' ? { acceptedAt: new Date('2026-10-04T18:05:00.000Z') } : null) as any)
    prismaMock.hybridContract.findFirst.mockResolvedValue(CONTRATO as any)
    mockCerrarSuscripcion.mockResolvedValue('CANCELADA')
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(mockCerrarSuscripcion).toHaveBeenCalledWith(VENUE, expect.objectContaining({ id: 'hc_1', stripeSubscriptionId: 'sub_1' }))
    expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
  })

  it('un FALLO de este ciclo sin compra (la tarjeta ya no estaba ligada): queda QUITADO y el botón no vuelve', async () => {
    apuntes.push(apunte({ estado: 'FALLO', purchaseId: null, updatedAt: new Date(FIN.getTime() + 5 * 60_000) }))
    const r = await quitarTarjeta(VENUE, 'staff_1')
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(apuntes[0].estado).toBe('QUITADO')
    expect(r.mensaje).toBe('Listo. No volveremos a intentar el cobro')
    expect(s.detach).toHaveBeenCalledWith('pm_1', {}, expect.anything())
  })
})

// Olas 11 a 13 de D: el lector del plan es estricto. Al guardar la tarjeta, la cobertura que decide (dentro del candado) lo es; la
// fecha del mensaje, ya guardada la tarjeta, sólo se muestra y degrada: la ruta y el webhook no fallan después de guardar.
describe('lectura incompleta del plan (olas 11-13 de D)', () => {
  it('la cobertura del candado no se lee → 503 sin apunte; ya guardada, el mensaje no la necesita', async () => {
    const { LecturaIncompletaError } = jest.requireActual('@/services/planesLibres/planQueManda')
    mockFin.mockRejectedValueOnce(new LecturaIncompletaError([VENUE]))
    await expect(aplicarTarjeta('seti_1', VENUE)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA', statusCode: 503 })
    expect(apuntes).toHaveLength(0)

    mockFin.mockImplementation(async (...a: unknown[]) => {
      if ((a[3] as { degradar?: boolean } | undefined)?.degradar) return null
      return FIN
    })
    const r = await aplicarTarjeta('seti_1', VENUE)
    expect(r).toMatchObject({ aplicada: true, mensaje: 'Listo. Tu tarjeta quedó guardada' })
    expect(apuntes).toHaveLength(1)
    expect(mockFin).toHaveBeenLastCalledWith(VENUE, expect.any(Date), expect.anything(), { degradar: true })
  })
})

// Ola E r4 (b1e r2 #4, Astra camino 1): «Cambiar tarjeta» cambia SÓLO la tarjeta. El plan, la publicación, la versión, el intervalo y el
// importe son los del apunte (lo que ella autorizó pagar), aunque una cortesía de otro plan termine la cobertura; y se confirma sólo
// si el apunte sigue igual que cuando abrió la ventana.
describe('ola E r4 · «Cambiar tarjeta» conserva lo que autorizó', () => {
  const BASICO = apunte({
    planId: 'BASICO_2',
    publicationId: 'pub_basico',
    importeCents: 49900,
    ofertaNumero: 5,
    revision: 3,
  })
  const obligacionDe = (a: any) => ({
    tipo: 'APUNTE',
    id: a.id,
    planId: a.planId,
    ofertaNumero: a.ofertaNumero,
    intervalo: a.intervalo,
    importeCents: a.importeCents,
    seCobraEl: FIN,
    hasta: null,
    estado: 'AL_DIA',
    apunte: { ...a },
  })
  beforeEach(() => {
    apuntes.push({ ...BASICO })
    // Encima, una cortesía Premium más larga: es la que termina la cobertura.
    mockCubre.mockResolvedValue({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'cl_cortesia', planId: 'PREMIUM' })
    mockObligacion.mockImplementation(async () => obligacionDe(apuntes[0]))
  })

  it('Básico con su tarjeta y una cortesía Premium encima: cambiar la tarjeta guarda el MISMO Básico (no «se cobra hoy»)', async () => {
    const r = await prepararTarjeta(VENUE, 'staff_1', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    expect(r.importeCents).toBe(49900)
    // Sin leer la publicación de la versión vigente: la del apunte.
    expect(prismaMock.planOfferVersion.findFirst).not.toHaveBeenCalled()
    const metadatos = s.crearSetupIntent.mock.calls[0][1]
    expect(metadatos).toEqual(
      expect.objectContaining({
        planId: 'BASICO_2',
        publicationId: 'pub_basico',
        importeCents: '49900',
        ofertaNumero: '5',
        apunteId: 'cav_1',
        apunteRevision: '3',
      }),
    )
    s.setupIntent.mockResolvedValue(siDe(metadatos))
    const aplicada = await aplicarTarjeta('seti_1', VENUE)
    expect(aplicada.aplicada).toBe(true)
    expect(apuntes.map(a => a.estado)).toEqual(['REEMPLAZADO', 'PENDIENTE'])
    expect(apuntes[1]).toEqual(
      expect.objectContaining({
        planId: 'BASICO_2',
        publicationId: 'pub_basico',
        intervalo: 'MONTHLY',
        importeCents: 49900,
        ofertaNumero: 5,
        stripePaymentMethodId: 'pm_nueva',
      }),
    )
  })

  it('pedir otro plan sigue siendo «se cobra hoy»; pedir otro intervalo, «cámbialo en Tu plan»', async () => {
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'PREMIUM', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      code: 'CAMBIO_SE_COBRA_HOY',
    })
    await expect(prepararTarjeta(VENUE, 'staff_1', { planId: 'BASICO_2', intervalo: 'YEARLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIAR_TARJETA_CONSERVA_EL_PLAN',
    })
    expect(venue.revisionDeTarjeta).toBe(4)
    expect(s.crearSetupIntent).not.toHaveBeenCalled()
  })

  it('la confirmación vieja (el apunte cambió después de abrir la ventana) se rechaza y desliga la tarjeta nueva', async () => {
    await prepararTarjeta(VENUE, 'staff_1', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    const metadatos = s.crearSetupIntent.mock.calls[0][1]
    // Mientras la ventana sigue abierta, el apunte cambió (otra revisión) sin tocar la del negocio.
    apuntes[0].revision = 4
    s.setupIntent.mockResolvedValue(siDe(metadatos))
    const r = await aplicarTarjeta('seti_1', VENUE)
    expect(r).toMatchObject({ aplicada: false, mensaje: 'Esta tarjeta no se guardó: hubo otro cambio después. Revisa tu plan.' })
    expect(apuntes).toHaveLength(1)
    expect(apuntes[0].estado).toBe('PENDIENTE')
    expect(s.detach).toHaveBeenCalledWith('pm_nueva', {}, expect.anything())
  })

  it('los metadatos no mandan: aunque digan otro plan o importe, se copia lo del apunte', async () => {
    await prepararTarjeta(VENUE, 'staff_1', { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    const metadatos = { ...s.crearSetupIntent.mock.calls[0][1], planId: 'PREMIUM', importeCents: '1' }
    s.setupIntent.mockResolvedValue(siDe(metadatos))
    await aplicarTarjeta('seti_1', VENUE)
    expect(apuntes[1]).toEqual(expect.objectContaining({ planId: 'BASICO_2', importeCents: 49900 }))
  })
})

describe('B2-S2 (Codex d3 plan r1 #2, r3 H3, H7) · «Quitar tarjeta» quita la obligación que vio la dueña', () => {
  beforeEach(() => mockGuardarQuienSeQueda.mockReset().mockResolvedValue(undefined))
  const VIEJA = { statusCode: 409, code: 'CONFIRMACION_VIEJA' }

  it('APUNTE: con su id y su revisión, la quita; con otro id u otra revisión, 409 sin quitar ni desligar nada', async () => {
    apuntes.push(apunte())
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_otro', revision: 1 })).rejects.toMatchObject(VIEJA)
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_1', revision: 2 })).rejects.toMatchObject(VIEJA)
    expect(apuntes[0].estado).toBe('PENDIENTE')
    expect(s.detach).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    const r = await quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_1', revision: 1 })
    expect(r.quitada).toBe(true)
    expect(apuntes[0].estado).toBe('QUITADO')
    // El segundo toque con la misma confirmación ya no encuentra esa obligación.
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_1', revision: 1 })).rejects.toMatchObject(VIEJA)
  })

  it('sin confirmación, como hoy (apps y MCP viejos)', async () => {
    apuntes.push(apunte())
    expect((await quitarTarjeta(VENUE, 'staff_1')).quitada).toBe(true)
  })

  it('COMPRA con su factura abierta: compara SU apunte (el de la compra), no `vivo ?? fallo`', async () => {
    apuntes.push(apunte({ estado: 'COBRANDO', purchaseId: 'hp_1' }))
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'hp_1', cobroAlVencerId: 'cav_1' })
    mockCerrar.mockResolvedValue('CERRADA')
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_x', revision: 1 })).rejects.toMatchObject(VIEJA)
    expect(mockCerrar).not.toHaveBeenCalled()
    await quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_1', revision: 1 })
    expect(mockCerrar).toHaveBeenCalledWith(VENUE, 'hp_1', 'staff_1')
  })

  it('CONTRATO: compara el contrato y su revisión; sin nada que quitar y con confirmación, 409', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({
      id: 'hc_1',
      revision: 3,
      purchaseId: 'hp_1',
      stripeSubscriptionId: 'sub_1',
      paidThrough: new Date('2099-01-01T00:00:00.000Z'),
    } as any)
    mockPagado.mockResolvedValue([{ planId: 'PRO', stripeSubscriptionId: 'sub_1', hasta: FIN }])
    mockCancelar.mockResolvedValue({ contractId: 'hc_1', revision: 4, cancelAt: FIN.toISOString() })
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'hc_1', revision: 2 })).rejects.toMatchObject(VIEJA)
    expect(mockCancelar).not.toHaveBeenCalled()
    await quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'hc_1', revision: 3 })
    expect(mockCancelar).toHaveBeenCalled()
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    await expect(quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'hc_1', revision: 3 })).rejects.toMatchObject(VIEJA)
  })

  it('«quién se queda» al pasar a Gratis: se guarda para el fin de la gracia, en la misma transacción; su error no quita nada', async () => {
    apuntes.push(apunte())
    // Una prueba con su tarjeta guardada: nada pagado todavía.
    prismaMock.contratoLocal.count.mockResolvedValue(0)
    prismaMock.$queryRaw.mockResolvedValue([{ n: 0 }] as any)
    await quitarTarjeta(VENUE, 'staff_1', { obligacionId: 'cav_1', revision: 1, keepStaffVenueIds: ['sv_dueña', 'sv_ana'] })
    expect(mockGuardarQuienSeQueda).toHaveBeenCalledWith(expect.anything(), VENUE, ['sv_dueña', 'sv_ana'], expect.any(Date), 0)
    const fecha: Date = mockGuardarQuienSeQueda.mock.calls[0][3]
    expect(fecha.getTime()).toBe(FIN.getTime() + 3 * 24 * 60 * 60 * 1000)

    apuntes.length = 0
    apuntes.push(apunte({ id: 'cav_2' }))
    ;(s.detach as jest.Mock).mockClear()
    mockGuardarQuienSeQueda.mockRejectedValueOnce(Object.assign(new Error('El propietario debe conservar su acceso.'), { statusCode: 400 }))
    await expect(quitarTarjeta(VENUE, 'staff_1', { keepStaffVenueIds: ['sv_ana'] })).rejects.toMatchObject({ statusCode: 400 })
    expect(s.detach).not.toHaveBeenCalled()
  })
})
