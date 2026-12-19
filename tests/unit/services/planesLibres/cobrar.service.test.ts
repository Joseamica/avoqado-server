/**
 * Planes libres E5 (E12, R36): cobrar la tarjeta guardada cuando termina la cobertura. La base es un arreglo en memoria (los apuntes),
 * la cobertura y el plazo se simulan (`loQueVence`, `sigueEnSuPlan`) y la compra híbrida es una falsa que hace lo esencial de la real:
 * una aceptación a la vez (el candado de obligaciones), la llave única por negocio y `alAceptar` dentro de «la transacción» (si lanza,
 * nada queda aceptado). Contra Postgres, con la compra híbrida real: `tests/integration/planesLibres/cobroAlVencer.integration.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockLoQueVence = jest.fn()
const mockSigue = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  loQueVence: (...a: unknown[]) => mockLoQueVence(...a),
  sigueEnSuPlan: (...a: unknown[]) => mockSigue(...a),
}))
const mockQuote = jest.fn()
const mockAccept = jest.fn()
jest.mock('@/services/launchCampaigns/hybridPurchase.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridPurchase.service'),
  createHybridQuote: (...a: unknown[]) => mockQuote(...a),
  acceptHybridQuote: (...a: unknown[]) => mockAccept(...a),
}))
const mockProvision = jest.fn()
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridProvision.service'),
  provisionHybridPurchase: (...a: unknown[]) => mockProvision(...a),
}))
const mockLockSeatCap = jest.fn()
jest.mock('@/services/access/seatCap.service', () => ({
  ...jest.requireActual('@/services/access/seatCap.service'),
  lockSeatCap: (...a: unknown[]) => mockLockSeatCap(...a),
}))
const mockMandar = jest.fn()
const mockRegistrar = jest.fn()
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  ...jest.requireActual('@/services/planesLibres/avisosDelPlan.service'),
  mandarAviso: (...a: unknown[]) => mockMandar(...a),
  registrarAviso: (...a: unknown[]) => mockRegistrar(...a),
}))
const s = { pmRetrieve: jest.fn(), pmList: jest.fn() }
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    paymentMethods: {
      retrieve: (...a: unknown[]) => s.pmRetrieve(...a),
      list: (...a: unknown[]) => s.pmList(...a),
    },
  },
}))
jest.mock('stripe')

import AppError from '@/errors/AppError'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'

const VENUE = 'cven1'
/** El plan termina el 4-ene a las 23:59 de Ciudad de México. */
const FIN = new Date('2027-01-05T05:59:00.000Z')
const HACE_4_MIN = new Date(FIN.getTime() + 4 * 60_000)
const DIA = 86_400_000
/** El 4-ene como medianoche UTC (la forma de `paraFecha`). */
const EL_4_ENE = new Date('2027-01-04T00:00:00.000Z')

let apuntes: any[]
let compras: Map<string, { id: string; venueId: string; status: string; clientKey: string }>
let staff: Set<string>

const cumple = (a: any, where: any) =>
  Object.entries(where ?? {}).every(([k, v]: [string, any]) =>
    v && typeof v === 'object' && 'gt' in v
      ? a[k] > v.gt
      : v && typeof v === 'object' && Array.isArray(v.in)
        ? v.in.includes(a[k])
        : a[k] === v,
  )
const aplicar = (a: any, data: any) => {
  for (const [k, v] of Object.entries(data))
    a[k] = v && typeof v === 'object' && 'increment' in (v as any) ? a[k] + (v as any).increment : v
}
const tarjeta = (id: string, fingerprint: string, last4 = '4242') => ({
  id,
  customer: 'cus_1',
  card: { fingerprint, brand: 'visa', last4 },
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
  revision: 1,
  ...over,
})
/** Lo que termina la cobertura (`loQueVence.alFin`), según de dónde viene. */
const PREPAGO_BASICO = { planId: 'BASICO', fuente: 'LOCAL', tipo: 'PREPAGO' }
const HIBRIDO_BASICO = { planId: 'BASICO', fuente: 'HIBRIDO', tipo: 'SUSCRIPCION' }
const CORTESIA_PREMIUM = { planId: 'PREMIUM', fuente: 'LOCAL', tipo: 'CORTESIA' }
const bitacora = (action: string) =>
  prismaMock.activityLog.create.mock.calls.map((c: any) => c[0].data).find((d: any) => d.action === action)

beforeEach(() => {
  apuntes = [apunte()]
  compras = new Map()
  staff = new Set(['staff_1'])
  prismaMock.$transaction.mockImplementation((cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock))
  prismaMock.cobroAlVencer.findMany.mockImplementation(async ({ where, take }: any) => {
    if (take === undefined) throw new Error('findMany sin tope')
    return apuntes
      .filter(a => cumple(a, where))
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, take)
      .map(a => ({ ...a }))
  })
  prismaMock.cobroAlVencer.findFirst.mockImplementation(async ({ where }: any) => apuntes.find(a => cumple(a, where)) ?? null)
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
  prismaMock.staff.findUnique.mockImplementation(async ({ where }: any) => (staff.has(where.id) ? { id: where.id } : null))
  prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
  prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1', timezone: 'America/Mexico_City' })
  prismaMock.activityLog.create.mockResolvedValue({})

  mockLoQueVence.mockResolvedValue({ manda: null, fin: FIN, alFin: null, quedaClasico: false })
  mockSigue.mockResolvedValue(true)
  s.pmRetrieve.mockImplementation(async (id: string) => tarjeta(id, `fp_${id}`))
  s.pmList.mockImplementation(async () => ({ data: [tarjeta('pm_1', 'fp_pm_1')] }))

  let n = 0
  mockQuote.mockImplementation(async () => ({ id: `hp_${++n}`, quoteHash: 'a'.repeat(64) }))
  // Una aceptación a la vez, como el candado de obligaciones; la llave es única por negocio; `alAceptar` lanza → nada queda aceptado.
  let fila: Promise<unknown> = Promise.resolve()
  mockAccept.mockImplementation((venueId: string, _staff: string, quoteId: string, { clientKey }: any, opciones: any) => {
    const r = fila.then(async () => {
      const ya = compras.get(clientKey)
      if (ya && ya.id !== quoteId)
        throw Object.assign(new Error('Esta llave ya corresponde a otro intento.'), { code: 'HYBRID_KEY_REUSED' })
      const compra = { id: quoteId, venueId, status: 'ACCEPTED', clientKey }
      await opciones.alAceptar(prismaMock, compra)
      compras.set(clientKey, compra)
      return compra
    })
    fila = r.catch(() => undefined)
    return r
  })
  mockProvision.mockResolvedValue({ status: 'PAYMENT_PENDING' })
  mockLockSeatCap.mockResolvedValue(undefined)
  mockMandar.mockResolvedValue(true)
  mockRegistrar.mockResolvedValue(undefined)
})

describe('cobrarApuntesVencidos', () => {
  it('prueba que terminó hace 4 min: COBRANDO y una compra con la publicación congelada aunque el plan esté retirado', async () => {
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    // La publicación EXACTA del apunte (la que vio la dueña), con su tarjeta y su apunte: no la vigente ni la lista de hoy.
    expect(mockQuote).toHaveBeenCalledWith(
      VENUE,
      'staff_1',
      { lines: [{ publicationId: 'pub_m' }] },
      // Codex b1e r1 #6: una suelta viva que el plan ya trae se reemplaza con él (con crédito), como en la compra de hoy.
      { paymentMethodId: 'pm_1', cobroAlVencerId: 'cav_1', reemplazarSueltasQueTrae: true },
    )
    expect(mockAccept).toHaveBeenCalledWith(
      VENUE,
      'staff_1',
      'hp_1',
      { quoteHash: 'a'.repeat(64), clientKey: 'cobro-cav_1-1' },
      expect.objectContaining({ cobroAlVencerId: 'cav_1', cobroSinLaDuena: true, importeMaximoCents: 58000 }),
    )
    // Dentro de la transacción de la aceptación: el candado del equipo y la relectura del apunte, la cobertura y el plazo.
    expect(mockLockSeatCap).toHaveBeenCalledWith(prismaMock, [VENUE])
    expect(mockSigue).toHaveBeenLastCalledWith(VENUE, expect.any(Date), prismaMock)
    expect(apuntes[0]).toEqual(
      expect.objectContaining({ estado: 'COBRANDO', purchaseId: 'hp_1', revision: 2, stripePaymentMethodId: 'pm_1' }),
    )
    expect(bitacora('COBRO_AL_VENCER_COBRANDO')).toEqual(
      expect.objectContaining({ staffId: 'staff_1', venueId: VENUE, entity: 'CobroAlVencer', entityId: 'cav_1' }),
    )
    // Después de confirmar, el aprovisionador (su cobro sin la dueña es E6).
    expect(mockProvision).toHaveBeenCalledWith(VENUE, 'hp_1')
    expect(mockProvision.mock.invocationCallOrder[0]).toBeGreaterThan(mockAccept.mock.invocationCallOrder[0])
  })

  it('con un prepago confirmado después del apunte: no cobra', async () => {
    // El prepago alarga la cobertura continua: la fecha se recorre sola (R39) y nada se lee en Stripe.
    mockLoQueVence.mockResolvedValue({ manda: null, fin: new Date(FIN.getTime() + 30 * DIA), alFin: null, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).not.toHaveBeenCalled()
    expect(s.pmList).not.toHaveBeenCalled()
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', revision: 1 }))
  })

  it('el prepago llega entre la lectura y la aceptación: nada queda aceptado y el apunte sigue PENDIENTE', async () => {
    mockLoQueVence
      .mockResolvedValueOnce({ manda: null, fin: FIN, alFin: null, quedaClasico: false })
      .mockResolvedValue({ manda: null, fin: new Date(FIN.getTime() + 30 * DIA), alFin: null, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(compras.size).toBe(0)
    expect(mockProvision).not.toHaveBeenCalled()
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', purchaseId: null, revision: 1 }))
  })

  it('pasado el corte: VENCIDO sin compra', async () => {
    mockSigue.mockResolvedValue(false)
    expect(await cobrarApuntesVencidos(new Date(FIN.getTime() + 3 * DIA + 60_000))).toEqual({
      cobrando: 0,
      vencidos: 1,
      pospuestos: 0,
      fallidos: 0,
    })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'VENCIDO', revision: 2, purchaseId: null }))
    expect(mockQuote).not.toHaveBeenCalled()
    expect(s.pmList).not.toHaveBeenCalled()
    expect(bitacora('COBRO_AL_VENCER_VENCIDO')).toEqual(expect.objectContaining({ staffId: 'staff_1', entityId: 'cav_1' }))
  })

  it('otra compra pendiente: se queda PENDIENTE', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'hp_otra' })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(prismaMock.hybridPurchase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } } }),
    )
    expect(mockQuote).not.toHaveBeenCalled()
    expect(apuntes[0].estado).toBe('PENDIENTE')

    // La otra aparece entre la lectura y la aceptación: la guardia de hoy la rechaza y el apunte sigue igual.
    prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
    mockAccept.mockRejectedValueOnce(Object.assign(new Error('Hay otra compra en curso'), { code: 'HYBRID_PURCHASE_IN_PROGRESS' }))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', purchaseId: null, revision: 1 }))
    expect(mockProvision).not.toHaveBeenCalled()
  })

  it('E6: una cotización del apunte que no se pudo aceptar en la última hora: no cotiza otra en cada pasada', async () => {
    prismaMock.hybridPurchase.findFirst.mockImplementation(async ({ where }: any) =>
      where.status === 'QUOTED' && where.cobroAlVencerId === 'cav_1' ? { id: 'hp_quoted' } : null,
    )
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(mockQuote).not.toHaveBeenCalled()
    expect(prismaMock.hybridPurchase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: VENUE,
          cobroAlVencerId: 'cav_1',
          status: 'QUOTED',
          createdAt: { gt: new Date(HACE_4_MIN.getTime() - 3_600_000) },
        },
      }),
    )
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', revision: 1 }))
  })

  it('dos procesos a la vez: una sola compra (llave cobro-<id>-<revisión>) y un solo cargo', async () => {
    const [a, b] = await Promise.all([cobrarApuntesVencidos(HACE_4_MIN), cobrarApuntesVencidos(HACE_4_MIN)])
    expect(a.cobrando + b.cobrando).toBe(1)
    expect(a.pospuestos + b.pospuestos).toBe(1)
    expect([...compras.values()]).toEqual([expect.objectContaining({ clientKey: 'cobro-cav_1-1' })])
    expect(mockProvision).toHaveBeenCalledTimes(1)
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'COBRANDO', revision: 2 }))
  })

  it('E6 ⚠️3: el apunte que volvió a PENDIENTE (un prepago cerró su compra) se cobra al nuevo fin con otra compra y otra llave', async () => {
    expect((await cobrarApuntesVencidos(HACE_4_MIN)).cobrando).toBe(1)
    // E6 cerró esa compra sin cobrar y devolvió el apunte (revision + 1, sin compra).
    compras.get('cobro-cav_1-1')!.status = 'CANCELLED'
    Object.assign(apuntes[0], { estado: 'PENDIENTE', purchaseId: null, revision: apuntes[0].revision + 1 })
    // Termina la cobertura que alargó el prepago.
    const despues = new Date(HACE_4_MIN.getTime() + 30 * DIA)
    mockLoQueVence.mockResolvedValue({ manda: null, fin: new Date(FIN.getTime() + 30 * DIA), alFin: null, quedaClasico: false })
    expect(await cobrarApuntesVencidos(despues)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect([...compras.keys()]).toEqual(['cobro-cav_1-1', 'cobro-cav_1-3'])
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'COBRANDO', purchaseId: 'hp_2', revision: 4 }))
  })

  it('la tarjeta del apunte ya no está ligada y no hay otra con su huella: FALLO, correo y sin compra', async () => {
    s.pmRetrieve.mockImplementation(async (id: string) => ({ ...tarjeta(id, `fp_${id}`), customer: null }))
    s.pmList.mockResolvedValue({ data: [tarjeta('pm_otra', 'fp_otra')] })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'FALLO', revision: 2, purchaseId: null }))
    expect(mockQuote).not.toHaveBeenCalled()
    // El aviso se registra en la misma transacción (para el día que terminó, en la zona del negocio) y sale después de confirmar.
    expect(mockRegistrar).toHaveBeenCalledWith(VENUE, 'COBRO_FALLIDO', EL_4_ENE, prismaMock)
    expect(mockMandar).toHaveBeenCalledWith(VENUE, 'COBRO_FALLIDO', EL_4_ENE)
    expect(mockMandar.mock.invocationCallOrder[0]).toBeGreaterThan(mockRegistrar.mock.invocationCallOrder[0])
    expect(bitacora('COBRO_AL_VENCER_FALLO')).toEqual(
      expect.objectContaining({ staffId: 'staff_1', entityId: 'cav_1', data: expect.objectContaining({ motivo: 'TARJETA_NO_LIGADA' }) }),
    )
  })

  it('la tarjeta ya no existe en Stripe: también FALLO; un error de Stripe que no la niega lo deja para la siguiente pasada', async () => {
    s.pmRetrieve.mockRejectedValueOnce(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0].estado).toBe('PENDIENTE')

    s.pmRetrieve.mockRejectedValueOnce(Object.assign(new Error('No such PaymentMethod'), { code: 'resource_missing' }))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
    expect(apuntes[0].estado).toBe('FALLO')
    expect(mockMandar).toHaveBeenCalledTimes(1)
  })

  // I1, reloj de error persistente (ola r3 #3; revisión de la ola de coherencia, Important 2 y Minor 3): el mismo apunte fallando con
  // cualquier error que no sea una carrera, durante 1 h o más desde su primer error (de esa revisión), pasa a FALLO con COBRO_FALLIDO,
  // una vez. Sólo lo que nunca se aclara con otra pasada (la oferta no es para este negocio) falla la primera vez. Una carrera nunca
  // echa a andar el reloj.
  const HORA = 60 * 60_000
  const primerError = (haceMs: number, revision = 1) =>
    Object.assign(apuntes[0], { primerErrorEn: new Date(HACE_4_MIN.getTime() - haceMs), primerErrorRevision: revision })

  it('I1: un error que nunca se aclara (la oferta no es para este negocio): FALLO la primera vez, con COBRO_FALLIDO', async () => {
    mockQuote.mockRejectedValueOnce(new AppError('No disponible.', 409, true, 'HYBRID_OFFER_INELIGIBLE'))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'FALLO', revision: 2, purchaseId: null }))
    expect(mockRegistrar).toHaveBeenCalledWith(VENUE, 'COBRO_FALLIDO', EL_4_ENE, prismaMock)
    expect(mockMandar).toHaveBeenCalledWith(VENUE, 'COBRO_FALLIDO', EL_4_ENE)
    expect(bitacora('COBRO_AL_VENCER_FALLO')).toEqual(
      expect.objectContaining({ data: expect.objectContaining({ motivo: 'COTIZACION', code: 'HYBRID_OFFER_INELIGIBLE' }) }),
    )
  })

  it.each([
    ['un cambio programado en Stripe (se aclara solo)', new AppError('Resuelve los cambios.', 409, true, 'CAMBIOS_PROGRAMADOS')],
    ['un 400 que depende de lo que tiene hoy', new AppError('Demasiadas sueltas.', 400, true, 'DEMASIADAS_SUELTAS')],
    ['otra obligación lo impide', new AppError('Otro plan lo impide.', 409, true, 'OBLIGACIONES_INCOMPATIBLES')],
    ['un pago de origen revertido', new AppError('El pago de origen se revirtió.', 409, true, 'HYBRID_TRANSFER_REVERSED')],
    ['Stripe no dejó verificar el saldo', new AppError('No pudimos verificar.', 409, true, 'HYBRID_FUNDING_UNVERIFIED')],
    ['un 409 sin código', new AppError('Este intento terminó.', 409, true)],
    ['la base o la red', new Error('Connection terminated unexpectedly')],
    ['un 503 «inténtalo en unos minutos»', new AppError('No pudimos revisar.', 503, true, 'OBLIGATIONS_UNVERIFIED')],
  ])('I1: %s: la primera vez echa a andar el reloj y sigue PENDIENTE; a la hora, FALLO con COBRO_FALLIDO', async (_caso, error) => {
    mockQuote.mockRejectedValueOnce(error)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', revision: 1 }))
    expect(mockMandar).not.toHaveBeenCalled()
    // El primer error de esta revisión echa a andar el reloj, sin tocar la revisión.
    expect(apuntes[0]).toEqual(expect.objectContaining({ primerErrorEn: HACE_4_MIN, primerErrorRevision: 1, revision: 1 }))

    // A los 59 min sigue PENDIENTE y el reloj no se mueve.
    primerError(59 * 60_000)
    mockQuote.mockRejectedValueOnce(error)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0].primerErrorEn).toEqual(new Date(HACE_4_MIN.getTime() - 59 * 60_000))

    // A la hora: FALLO, una vez.
    primerError(HORA)
    mockQuote.mockRejectedValueOnce(error)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'FALLO', revision: 2 }))
    expect(mockRegistrar).toHaveBeenCalledWith(VENUE, 'COBRO_FALLIDO', EL_4_ENE, prismaMock)
    expect(mockMandar).toHaveBeenCalledTimes(1)
    expect(bitacora('COBRO_AL_VENCER_FALLO')).toEqual(
      expect.objectContaining({ data: expect.objectContaining({ motivo: 'ERROR_PERSISTENTE' }) }),
    )
  })

  it('I1: Stripe que no deja leer la tarjeta también corre el reloj (antes se quedaba callado hasta VENCIDO)', async () => {
    s.pmRetrieve.mockRejectedValue(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', primerErrorEn: HACE_4_MIN }))
    primerError(HORA)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 1 })
    expect(bitacora('COBRO_AL_VENCER_FALLO')).toEqual(
      expect.objectContaining({ data: expect.objectContaining({ motivo: 'ERROR_PERSISTENTE', code: 'ERROR' }) }),
    )
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('I1: el reloj es de la revisión: un primer error de otra revisión no cuenta', async () => {
    primerError(2 * HORA, 0)
    mockQuote.mockRejectedValueOnce(new AppError('Resuelve los cambios.', 409, true, 'CAMBIOS_PROGRAMADOS'))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', primerErrorEn: HACE_4_MIN, primerErrorRevision: 1 }))
  })

  it.each([
    ['un cobro en curso (candado)', new AppError('Hay un cobro en curso.', 409, true, 'COBRO_EN_CURSO')],
    ['la otra pasada del mismo apunte (candado)', new AppError('Ya hay una compra en curso.', 409, true, 'PURCHASE_IN_PROGRESS')],
    ['una compra pendiente', new AppError('Ya hay una compra pendiente.', 409, true, 'HYBRID_PURCHASE_IN_PROGRESS')],
    ['una oferta que se está preparando', new AppError('La oferta cambió.', 409, true, 'HYBRID_OFFER_UNAVAILABLE')],
    ['una cortesía recién dada', new AppError('Ya tiene un plan vigente.', 409, true, 'PLAN_LOCAL_VIGENTE')],
    ['la cotización cambió entre medio', new AppError('Revisa la cotización.', 409, true, 'HYBRID_QUOTE_STALE')],
  ])('I1: una carrera (%s) nunca echa a andar el reloj, ni con un primer error de hace horas', async (_caso, error) => {
    mockQuote.mockRejectedValueOnce(error)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0].primerErrorEn).toBeUndefined()
    primerError(3 * HORA)
    mockQuote.mockRejectedValueOnce(error)
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', revision: 1 }))
    expect(mockMandar).not.toHaveBeenCalled()
  })

  it('la tarjeta quedó con otra de su misma huella: cobra con ésa y el apunte la guarda', async () => {
    s.pmList.mockResolvedValue({ data: [tarjeta('pm_misma', 'fp_pm_1', '1111')] })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).toHaveBeenCalledWith(VENUE, 'staff_1', expect.anything(), {
      paymentMethodId: 'pm_misma',
      cobroAlVencerId: 'cav_1',
      reemplazarSueltasQueTrae: true,
    })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'COBRANDO', stripePaymentMethodId: 'pm_misma', tarjetaUltimos4: '1111' }))
  })

  it('el empleado que guardó la tarjeta ya no existe: cobra y el ActivityLog va con staffId null', async () => {
    staff.clear()
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    // La compra necesita quién la cotizó: el actor de sistema, que la bitácora guarda sin persona.
    expect(mockQuote).toHaveBeenCalledWith(VENUE, 'SYSTEM', expect.anything(), expect.anything())
    expect(bitacora('COBRO_AL_VENCER_COBRANDO')).toEqual(expect.objectContaining({ staffId: null, entityId: 'cav_1' }))
  })

  it('reinicio entre aceptar y aprovisionar: el conciliador termina la compra', async () => {
    // El proceso muere al aprovisionar: la compra ya quedó aceptada y el apunte en COBRANDO con ella, en la misma transacción.
    mockProvision.mockRejectedValueOnce(new Error('se cayó el proceso'))
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'COBRANDO', purchaseId: 'hp_1' }))
    // La siguiente pasada no cotiza ni acepta otra vez: esa compra la termina el conciliador de hoy (la integración lo prueba).
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).toHaveBeenCalledTimes(1)
    expect(mockAccept).toHaveBeenCalledTimes(1)
  })

  it('(Codex b1e r1 #1) el plan que termina la cobertura ya es otro (cambio por transferencia): no cobra y el apunte queda REEMPLAZADO', async () => {
    // La dueña guardó la tarjeta para renovar Pro y después cambió a Básico por transferencia: lo que vence es el Básico.
    mockLoQueVence.mockResolvedValue({ manda: null, fin: FIN, alFin: PREPAGO_BASICO, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 1, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).not.toHaveBeenCalled()
    expect(s.pmList).not.toHaveBeenCalled()
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'REEMPLAZADO', revision: 2, purchaseId: null }))
    expect(bitacora('COBRO_AL_VENCER_REEMPLAZADO')).toEqual(
      expect.objectContaining({ entityId: 'cav_1', data: expect.objectContaining({ motivo: 'OTRO_PLAN', planQueTermina: 'BASICO' }) }),
    )
    expect(mockMandar).not.toHaveBeenCalled()
  })

  it('(Codex b1e r1 #1) el mismo plan termina la cobertura: cobra; si cambia entre la lectura y la aceptación, nada queda aceptado', async () => {
    mockLoQueVence.mockResolvedValue({ manda: null, fin: FIN, alFin: { planId: 'PRO' }, quedaClasico: false })
    expect((await cobrarApuntesVencidos(HACE_4_MIN)).cobrando).toBe(1)

    apuntes = [apunte()]
    compras = new Map()
    mockLoQueVence
      .mockResolvedValueOnce({ manda: null, fin: FIN, alFin: { planId: 'PRO' }, quedaClasico: false })
      .mockResolvedValue({ manda: null, fin: FIN, alFin: PREPAGO_BASICO, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 1, fallidos: 0 })
    expect(compras.size).toBe(0)
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'PENDIENTE', purchaseId: null, revision: 1 }))
  })

  // M1 (revisión de r1): sólo otro plan que ella pagó o contrató (un prepago confirmado, una compra) reemplaza su tarjeta. Una cortesía
  // del FOUNDER que dura más que su plan no la cierra: «Tu plan» y los correos prometieron cobrarla al fin de la cortesía
  // (`loQueVence.fin`), y ese día se cobra el plan que ella eligió.
  it('M1: una cortesía de otro plan termina la cobertura: cobra su plan al fin de la cortesía, sin cerrar el apunte', async () => {
    mockLoQueVence.mockResolvedValue({ manda: null, fin: FIN, alFin: CORTESIA_PREMIUM, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 1, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).toHaveBeenCalledWith(VENUE, 'staff_1', { lines: [{ publicationId: 'pub_m' }] }, expect.anything())
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'COBRANDO', purchaseId: 'hp_1' }))
    expect(bitacora('COBRO_AL_VENCER_REEMPLAZADO')).toBeUndefined()
  })

  it('M1: una compra de otro plan (híbrido) sí lo reemplaza: REEMPLAZADO sin cobrar', async () => {
    mockLoQueVence.mockResolvedValue({ manda: null, fin: FIN, alFin: HIBRIDO_BASICO, quedaClasico: false })
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 1, pospuestos: 0, fallidos: 0 })
    expect(mockQuote).not.toHaveBeenCalled()
    expect(apuntes[0]).toEqual(expect.objectContaining({ estado: 'REEMPLAZADO' }))
  })

  it('(ola r6, D) sin apuntes: una sola lectura acotada (50, por estado) y nada más; ni cotiza, ni escribe, ni manda correos', async () => {
    apuntes = []
    expect(await cobrarApuntesVencidos(HACE_4_MIN)).toEqual({ cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 })
    expect(prismaMock.cobroAlVencer.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.cobroAlVencer.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { estado: 'PENDIENTE' }, take: 50 }))
    expect(mockLoQueVence).not.toHaveBeenCalled()
    expect(mockQuote).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()
  })

  it('recorre los PENDIENTES en páginas de 50, sin repetir ninguno', async () => {
    mockLoQueVence.mockResolvedValue({ manda: null, fin: new Date(FIN.getTime() + DIA), alFin: null, quedaClasico: false })
    apuntes = Array.from({ length: 120 }, (_, i) => apunte({ id: `cav_${String(i).padStart(3, '0')}` }))
    await cobrarApuntesVencidos(HACE_4_MIN)
    expect(prismaMock.cobroAlVencer.findMany).toHaveBeenCalledTimes(3)
    expect(prismaMock.cobroAlVencer.findMany.mock.calls.every((c: any) => c[0].take === 50)).toBe(true)
    expect(mockLoQueVence).toHaveBeenCalledTimes(120)
  })
})
