/**
 * Planes libres E8 (R35, R42): «Pagar ahora» en los 3 días después de que el cobro con tarjeta no pasó. La cobertura se simula
 * (`finDeCobertura`), Stripe y el conciliador son falsos, y la compra híbrida es una falsa con lo esencial de la real: la llave única
 * por negocio y `alAceptar` dentro de «la transacción» (si lanza, nada queda aceptado).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { ConflictError } from '@/errors/AppError'
import logger from '@/config/logger'

const mockFin = jest.fn()
const mockObligacion = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  // Ola E r4: el plazo sale del estado común (la cobertura y la obligación).
  estadoDelPlan: async (...a: unknown[]) => ({ manda: { finDeCobertura: await mockFin(...a) }, obligacion: mockObligacion() ?? null }),
}))
const mockQuote = jest.fn()
const mockAccept = jest.fn()
jest.mock('@/services/launchCampaigns/hybridPurchase.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridPurchase.service'),
  createHybridQuote: (...a: unknown[]) => mockQuote(...a),
  acceptHybridQuote: (...a: unknown[]) => mockAccept(...a),
}))
const mockCerrar = jest.fn()
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridProvision.service'),
  cerrarCompraDeApunte: (...a: unknown[]) => mockCerrar(...a),
}))
const mockReconcile = jest.fn()
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridLifecycle.service'),
  reconcileHybridPurchase: (...a: unknown[]) => mockReconcile(...a),
}))
const mockLockSeatCap = jest.fn()
jest.mock('@/services/access/seatCap.service', () => ({
  ...jest.requireActual('@/services/access/seatCap.service'),
  lockSeatCap: (...a: unknown[]) => mockLockSeatCap(...a),
}))
const mockLog = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: (...a: unknown[]) => mockLog(...a),
}))
const s = { subRetrieve: jest.fn(), invRetrieve: jest.fn() }
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    subscriptions: { retrieve: (...a: unknown[]) => s.subRetrieve(...a) },
    invoices: { retrieve: (...a: unknown[]) => s.invRetrieve(...a) },
  },
}))
jest.mock('stripe')

import { pagarAhora, pagarAhoraLoAceptaria } from '@/services/planesLibres/cobroAlVencer/pagarAhora.service'
import { esDeEsteCiclo } from '@/services/planesLibres/planQueManda'

const VENUE = 'cven1'
const STAFF = 'staff_1'
const DIA = 86_400_000
/** El plan terminó ayer: hoy es el día 2 de sus 3. */
const FIN = new Date(Date.now() - DIA)
const HASH = 'a'.repeat(64)

let apuntes: any[]
let compras: any[]
let contratos: any[]

const cumple = (x: any, where: any) =>
  Object.entries(where ?? {}).every(([k, v]: [string, any]) =>
    v && typeof v === 'object' && Array.isArray(v.in)
      ? v.in.includes(x[k])
      : v && typeof v === 'object' && Array.isArray(v.notIn)
        ? !v.notIn.includes(x[k])
        : x[k] === v,
  )
const apunte = (over: Record<string, unknown> = {}) => ({
  id: 'cav_1',
  venueId: VENUE,
  estado: 'FALLO',
  publicationId: 'pub_m',
  importeCents: 58000,
  revision: 4,
  purchaseId: 'hp_auto',
  updatedAt: new Date(),
  ...over,
})
/** La compra automática del apunte (E5 la acepta ya terminada la cobertura), con su factura abierta (el banco la rechazó). */
const automatica = (over: Record<string, unknown> = {}) => ({
  id: 'hp_auto',
  venueId: VENUE,
  status: 'PAYMENT_PENDING',
  cobroAlVencerId: 'cav_1',
  cobroSinLaDuena: true,
  clientKey: 'cobro-al-vencer-cav_1',
  initialInvoiceId: 'in_auto',
  quoteHash: HASH,
  createdAt: new Date(FIN.getTime() + 60_000),
  acceptedAt: new Date(FIN.getTime() + 60_000),
  ...over,
})
const factura = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'open',
  amount_due: 58000,
  hosted_invoice_url: `https://pay.stripe/${id}`,
  ...over,
})
/** Ola r5 (B): la suscripción que cobra (la obligación del estado común), en SUS 3 días tras un rechazo. */
const renovando = (o: Record<string, unknown> = {}) =>
  mockObligacion.mockReturnValue({
    tipo: 'SUSCRIPCION',
    id: 'hc_ren',
    seCobraEl: FIN,
    estado: 'FALLO',
    stripeSubscriptionId: 'sub_ren',
    ...o,
  })
const auditoria = () =>
  prismaMock.activityLog.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.action === 'PLAN_PAGAR_AHORA')

beforeEach(() => {
  mockObligacion.mockReset().mockReturnValue(null)
  apuntes = [apunte()]
  compras = [automatica()]
  contratos = []
  mockFin.mockResolvedValue(FIN)
  prismaMock.$transaction.mockImplementation((cb: (tx: unknown) => Promise<unknown>) => cb(prismaMock))
  prismaMock.cobroAlVencer.findFirst.mockImplementation(async ({ where }: any) => {
    const hit = apuntes.filter(a => cumple(a, where)).sort((a, b) => b.updatedAt - a.updatedAt)
    return hit[0] ? { ...hit[0] } : null
  })
  prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) => {
    if (where.id) return compras.find(c => c.id === where.id) ?? null
    const k = where.venueId_clientKey
    return compras.find(c => c.venueId === k.venueId && c.clientKey === k.clientKey) ?? null
  })
  prismaMock.hybridPurchase.findFirst.mockImplementation(async ({ where }: any) => {
    const hit = compras.filter(c => cumple(c, where)).sort((a, b) => b.createdAt - a.createdAt)
    return hit[0] ?? null
  })
  // Ola r6 (N): el contrato de la obligación es uno solo: una lectura por su id.
  prismaMock.hybridContract.findFirst.mockImplementation(async () => contratos[0] ?? null)
  prismaMock.activityLog.create.mockResolvedValue({})
  mockReconcile.mockResolvedValue({ status: 'ACTIVE' })
  mockCerrar.mockImplementation(async (_v: string, id: string) => {
    const c = compras.find(x => x.id === id)
    if (c) c.status = 'CANCELLED'
    return 'CERRADA'
  })
  s.invRetrieve.mockImplementation(async (id: string) => factura(id))
  let n = 0
  mockQuote.mockImplementation(async () => ({ id: `hp_${++n}`, quoteHash: HASH }))
  // La llave es única por negocio; `alAceptar` lanza → nada queda aceptado.
  mockAccept.mockImplementation(async (venueId: string, _staff: string, quoteId: string, input: any, opciones: any) => {
    if (compras.some(c => c.clientKey === input.clientKey && c.id !== quoteId))
      throw new ConflictError('Esta llave ya corresponde a otro intento.', 'HYBRID_KEY_REUSED')
    const compra = {
      id: quoteId,
      venueId,
      status: 'ACCEPTED',
      cobroAlVencerId: opciones.cobroAlVencerId ?? null,
      cobroSinLaDuena: !!opciones.cobroSinLaDuena,
      clientKey: input.clientKey,
      initialInvoiceId: null,
      quoteHash: input.quoteHash,
      createdAt: new Date(),
    }
    await opciones.alAceptar?.(prismaMock, compra)
    compras.push(compra)
    return compra
  })
})

describe('«Pagar ahora» en los 3 días (E8)', () => {
  it('renovación fallida de una tarjeta viva, sin apunte → la liga de SU factura', async () => {
    apuntes = []
    compras = []
    renovando()
    contratos = [{ purchaseId: 'hp_ren', stripeSubscriptionId: 'sub_ren' }]
    mockReconcile.mockResolvedValue({ status: 'RENEWAL_PENDING' })
    s.subRetrieve.mockResolvedValue({ id: 'sub_ren', latest_invoice: factura('in_ren') })

    await expect(pagarAhora(VENUE, STAFF, 'llave-ren-1')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_ren' })
    expect(mockReconcile).toHaveBeenCalledWith(VENUE, 'hp_ren')
    expect(s.subRetrieve).toHaveBeenCalledWith('sub_ren', { expand: ['latest_invoice'] })
    expect(mockQuote).not.toHaveBeenCalled()
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PLAN_PAGAR_AHORA',
        staffId: STAFF,
        venueId: VENUE,
        entityId: 'hp_ren',
        data: expect.objectContaining({ camino: 'FACTURA', origen: 'RENOVACION', invoiceId: 'in_ren' }),
      }),
    )
    // Sólo el contrato de la obligación (ola r5, B), vivo, v2 y con su compra ya entregada.
    expect(prismaMock.hybridContract.findMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'hc_ren', venueId: VENUE, endedAt: null, planId: { not: null }, purchase: { status: 'COMPLETED' } },
      }),
    )
  })

  it('(ola r5, B) la renovación se paga en SUS 3 días aunque una cortesía siga cubriendo; sin rechazo todavía, 409 COBRO_EN_CURSO', async () => {
    apuntes = []
    compras = []
    // La cortesía cubre 10 días más; la suscripción falló ayer.
    mockFin.mockResolvedValue(new Date(Date.now() + 10 * DIA))
    renovando()
    contratos = [{ purchaseId: 'hp_ren', stripeSubscriptionId: 'sub_ren' }]
    mockReconcile.mockResolvedValue({ status: 'RENEWAL_PENDING' })
    s.subRetrieve.mockResolvedValue({ id: 'sub_ren', latest_invoice: factura('in_ren') })
    await expect(pagarAhora(VENUE, STAFF, 'llave-ren-b1')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_ren' })

    // Su periodo terminó pero Stripe no ha dicho que falló: la está cobrando.
    renovando({ estado: 'COBRANDO' })
    await expect(pagarAhora(VENUE, STAFF, 'llave-ren-b2')).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    // Pasados SUS 3 días ya no se paga aquí, aunque la cortesía siga.
    renovando({ seCobraEl: new Date(Date.now() - 4 * DIA) })
    await expect(pagarAhora(VENUE, STAFF, 'llave-ren-b3')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('una renovación fallida y un apunte en FALLO a la vez → gana la factura de la renovación', async () => {
    renovando()
    contratos = [{ purchaseId: 'hp_ren', stripeSubscriptionId: 'sub_ren' }]
    mockReconcile.mockResolvedValue({ status: 'RENEWAL_PENDING' })
    s.subRetrieve.mockResolvedValue({ id: 'sub_ren', latest_invoice: factura('in_ren') })

    await expect(pagarAhora(VENUE, STAFF, 'llave-ren-2')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_ren' })
    expect(s.invRetrieve).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('un contrato v2 al corriente no manda a ninguna factura: sigue con el apunte', async () => {
    contratos = [{ purchaseId: 'hp_ok', stripeSubscriptionId: 'sub_ok' }]
    await expect(pagarAhora(VENUE, STAFF, 'llave-ok-1')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_auto' })
    expect(s.subRetrieve).not.toHaveBeenCalled()
  })

  it('apunte en FALLO con la factura de su compra todavía abierta y el mismo importe → la liga de esa factura', async () => {
    await expect(pagarAhora(VENUE, STAFF, 'llave-fallo-1')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_auto' })
    expect(s.invRetrieve).toHaveBeenCalledWith('in_auto')
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(mockQuote).not.toHaveBeenCalled()
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 'hp_auto', data: expect.objectContaining({ camino: 'FACTURA', origen: 'APUNTE' }) }),
    )
  })

  it('apunte en REVISAR con una compra suya («Pagar ahora» anterior) y su factura abierta → esa liga, aunque el importe no sea el guardado', async () => {
    apuntes = [apunte({ estado: 'REVISAR' })]
    compras = [
      automatica({ status: 'CANCELLED' }),
      automatica({ id: 'hp_suya', cobroSinLaDuena: false, clientKey: 'llave-vieja', initialInvoiceId: 'in_suya', createdAt: new Date() }),
    ]
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { amount_due: 55000 }))
    await expect(pagarAhora(VENUE, STAFF, 'llave-revisar-1')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_suya' })
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('factura vencida → cierra la compra anterior y cotiza una nueva con la dueña presente: su llave, el apunte, sin tarjeta ni tope', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { status: 'void' }))

    const r = await pagarAhora(VENUE, STAFF, 'llave-nueva-1')
    expect(r).toEqual({ tipo: 'COMPRA', quoteId: 'hp_1', quoteHash: HASH })
    expect(mockCerrar).toHaveBeenCalledWith(VENUE, 'hp_auto', STAFF)
    // La publicación del apunte (R19, R26) y su `cobroAlVencerId`; sin `paymentMethodId`: paga en la página de Stripe (sin off_session).
    expect(mockQuote).toHaveBeenCalledWith(
      VENUE,
      STAFF,
      { lines: [{ publicationId: 'pub_m' }] },
      { cobroAlVencerId: 'cav_1', reemplazarSueltasQueTrae: true },
    )
    const [, , quoteId, input, opciones] = mockAccept.mock.calls[0]
    expect(quoteId).toBe('hp_1')
    expect(input).toEqual({ quoteHash: HASH, clientKey: 'llave-nueva-1' })
    expect(opciones.cobroAlVencerId).toBe('cav_1')
    expect(opciones.cobroSinLaDuena).toBeUndefined()
    expect(opciones.importeMaximoCents).toBeUndefined()
    expect(mockLockSeatCap).toHaveBeenCalledWith(prismaMock, [VENUE])
    expect(auditoria()).toEqual([
      expect.objectContaining({
        staffId: STAFF,
        venueId: VENUE,
        entityId: 'hp_1',
        data: expect.objectContaining({ camino: 'COMPRA', apunteId: 'cav_1' }),
      }),
    ])
    // El apunte no se toca: queda HECHO al entregarse la compra (entregaDePlan).
    expect(prismaMock.cobroAlVencer.update).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()
  })

  it('el importe subió: E6 cerró la compra automática y dejó el apunte en REVISAR → compra nueva al precio del apunte, sin la factura vieja', async () => {
    apuntes = [apunte({ estado: 'REVISAR' })]
    compras = [automatica({ status: 'CANCELLED' })]
    await expect(pagarAhora(VENUE, STAFF, 'llave-importe-1')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_1', quoteHash: HASH })
    expect(s.invRetrieve).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(mockQuote).toHaveBeenCalledWith(
      VENUE,
      STAFF,
      { lines: [{ publicationId: 'pub_m' }] },
      { cobroAlVencerId: 'cav_1', reemplazarSueltasQueTrae: true },
    )
  })

  it('factura automática abierta que cobra MÁS que lo guardado (E6 no la deja así; por si acaso) → no la manda ahí: cierra y compra nueva', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { amount_due: 61000 }))
    await expect(pagarAhora(VENUE, STAFF, 'llave-importe-2')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_1', quoteHash: HASH })
    expect(mockCerrar).toHaveBeenCalledWith(VENUE, 'hp_auto', STAFF)
  })

  it('factura automática abierta que cobra MENOS (saldo a favor en Stripe, R38/R40) → la misma factura, sin cerrar ni cotizar', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { amount_due: 52000 }))
    await expect(pagarAhora(VENUE, STAFF, 'llave-importe-3')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_auto' })
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('FALLO de un ciclo anterior: rechazo en el ciclo 1 → pagó por transferencia → ese periodo también terminó → 409 SIN_COBRO_PENDIENTE, sin vender el plan del apunte viejo', async () => {
    // Ciclo 1: su cobertura terminó hace 35 días y el banco rechazó la tarjeta; la compra automática quedó cerrada.
    const FIN_1 = new Date(FIN.getTime() - 34 * DIA)
    apuntes = [apunte({ updatedAt: new Date(FIN_1.getTime() + 120_000) })]
    compras = [
      automatica({ status: 'CANCELLED', createdAt: new Date(FIN_1.getTime() + 60_000), acceptedAt: new Date(FIN_1.getTime() + 60_000) }),
    ]
    // Hoy: terminó el periodo que pagó por transferencia (FIN, ayer) y no tiene tarjeta guardada.
    const e = await pagarAhora(VENUE, STAFF, 'llave-ciclo-viejo').catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
    expect(e.message).toMatch(/Pagar con tarjeta/)
    expect(mockQuote).not.toHaveBeenCalled()
    expect(mockAccept).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(s.invRetrieve).not.toHaveBeenCalled()
  })

  it('FALLO sin compra (la tarjeta ya no estaba ligada): de este ciclo → compra nueva; de un ciclo anterior → 409 SIN_COBRO_PENDIENTE', async () => {
    compras = []
    apuntes = [apunte({ purchaseId: null, updatedAt: new Date(FIN.getTime() + 60_000) })]
    await expect(pagarAhora(VENUE, STAFF, 'llave-sin-compra-1')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_1', quoteHash: HASH })

    compras = []
    apuntes = [apunte({ purchaseId: null, updatedAt: new Date(FIN.getTime() - 33 * DIA) })]
    await expect(pagarAhora(VENUE, STAFF, 'llave-sin-compra-2')).rejects.toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
    expect(mockQuote).toHaveBeenCalledTimes(1)
  })

  it('el conciliador del contrato falla (HYBRID_DELIVERY_UNVERIFIED) → se registra y sigue con el apunte', async () => {
    // Ola r5 (B): sólo el contrato de la obligación; si su conciliador falla, sigue con el apunte.
    renovando()
    contratos = [{ purchaseId: 'hp_malo', stripeSubscriptionId: 'sub_malo' }]
    mockReconcile.mockImplementation(async (_v: string, id: string) => {
      if (id === 'hp_malo') throw new ConflictError('No se pudo verificar la entrega.', 'HYBRID_DELIVERY_UNVERIFIED')
      return { status: 'ACTIVE' }
    })
    await expect(pagarAhora(VENUE, STAFF, 'llave-conciliador')).resolves.toEqual({ tipo: 'FACTURA', url: 'https://pay.stripe/in_auto' })
    expect(mockReconcile).toHaveBeenCalledWith(VENUE, 'hp_malo')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Pagar ahora'),
      expect.objectContaining({ venueId: VENUE, purchaseId: 'hp_malo' }),
    )
  })

  it('la compra automática ya se cerró (sus 23 h pasaron) → compra nueva sin cerrar nada', async () => {
    compras = [automatica({ status: 'EXPIRED' })]
    await expect(pagarAhora(VENUE, STAFF, 'llave-exp-1')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_1', quoteHash: HASH })
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('doble toque con la misma llave → la misma compra, sin cotizar otra', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { status: 'void' }))
    const primero = await pagarAhora(VENUE, STAFF, 'llave-doble-1')
    const segundo = await pagarAhora(VENUE, STAFF, 'llave-doble-1')
    expect(segundo).toEqual(primero)
    expect(mockQuote).toHaveBeenCalledTimes(1)
    expect(auditoria()).toHaveLength(1)
  })

  it('B2-S2 (Codex d3 plan r3 H1): al recargar con la misma llave, la misma compra aunque ya se cobró y el plan quedó cubierto', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { status: 'void' }))
    const primero = await pagarAhora(VENUE, STAFF, 'llave-recarga-1')
    // Se cobró: el plan ya está cubierto (el plazo de «Pagar ahora» contestaría 409 PLAN_CUBIERTO a una llave nueva).
    mockFin.mockResolvedValue(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000))
    await expect(pagarAhora(VENUE, STAFF, 'llave-recarga-1')).resolves.toEqual(primero)
    await expect(pagarAhora(VENUE, STAFF, 'llave-nueva-2')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('Codex b2-s2 r1 #6: el otro toque con la misma llave cobró mientras éste revisaba el plazo → la compra del otro, no 409', async () => {
    const otra = {
      ...automatica(),
      id: 'hp_otro_2',
      status: 'ACCEPTED',
      cobroSinLaDuena: false,
      clientKey: 'llave-carrera-2',
      createdAt: new Date(),
    }
    // Éste busca la llave antes de que el otro la guarde; entre tanto el otro cobra y el plan queda cubierto.
    ;(prismaMock.hybridPurchase.findUnique as jest.Mock).mockImplementationOnce(async () => {
      compras.push(otra)
      mockFin.mockResolvedValue(new Date(Date.now() + 30 * DIA))
      return null
    })
    await expect(pagarAhora(VENUE, STAFF, 'llave-carrera-2')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_otro_2', quoteHash: HASH })
  })

  it('doble toque A LA VEZ: el otro aceptó con la misma llave mientras éste cotizaba → la compra del otro', async () => {
    compras = [automatica({ status: 'EXPIRED' })]
    mockAccept.mockImplementationOnce(async () => {
      compras.push({
        ...automatica(),
        id: 'hp_otro',
        status: 'ACCEPTED',
        cobroSinLaDuena: false,
        clientKey: 'llave-carrera',
        createdAt: new Date(),
      })
      throw new ConflictError('Esta llave ya corresponde a otro intento.', 'HYBRID_KEY_REUSED')
    })
    await expect(pagarAhora(VENUE, STAFF, 'llave-carrera')).resolves.toEqual({ tipo: 'COMPRA', quoteId: 'hp_otro', quoteHash: HASH })
  })

  it('una llave de otro intento (el cobro automático o una compra que no es de un apunte) → 409 HYBRID_KEY_REUSED', async () => {
    await expect(pagarAhora(VENUE, STAFF, 'cobro-al-vencer-cav_1')).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_KEY_REUSED' })
    compras.push({ ...automatica(), id: 'hp_e2', cobroAlVencerId: null, cobroSinLaDuena: false, clientKey: 'llave-e2' })
    await expect(pagarAhora(VENUE, STAFF, 'llave-e2')).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_KEY_REUSED' })
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('día 4 (pasaron sus 3 días) → 409 FUERA_DE_PLAZO, sin leer Stripe ni cotizar; sin cobertura también', async () => {
    mockFin.mockResolvedValue(new Date(Date.now() - 3 * DIA - 60_000))
    await expect(pagarAhora(VENUE, STAFF, 'llave-dia4')).rejects.toMatchObject({ statusCode: 409, code: 'FUERA_DE_PLAZO' })
    mockFin.mockResolvedValue(null)
    const e = await pagarAhora(VENUE, STAFF, 'llave-dia4').catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'FUERA_DE_PLAZO' })
    expect(e.message).toMatch(/Pagar con tarjeta/)
    expect(mockReconcile).not.toHaveBeenCalled()
    expect(s.invRetrieve).not.toHaveBeenCalled()
    expect(mockQuote).not.toHaveBeenCalled()
  })

  // B4 H3 (prueba de caracterización, freno 1): un aviso de cobro rechazado ya viejo (la obligación sigue en FALLO) NO manda a cobrar
  // algo que Stripe ya tiene pagado: «Pagar ahora» pide la factura abierta de verdad y, sin ella ni apunte del ciclo, no hay cobro.
  describe('B4 H3: el FALLO de un aviso viejo no cobra lo que ya se pagó', () => {
    const avisoViejo = () => {
      apuntes = []
      compras = []
      renovando() // el aviso dice FALLO
      contratos = [{ purchaseId: 'hp_ren', stripeSubscriptionId: 'sub_ren' }]
    }

    it('el conciliador dice que la renovación ya no está pendiente (se pagó) → 409 SIN_COBRO_PENDIENTE, sin cotizar ni comprar', async () => {
      avisoViejo()
      mockReconcile.mockResolvedValue({ status: 'ACTIVE' })
      await expect(pagarAhora(VENUE, STAFF, 'llave-h3-a')).rejects.toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
      await expect(pagarAhoraLoAceptaria(VENUE, new Date())).resolves.toBe(false)
      expect(mockQuote).not.toHaveBeenCalled()
      expect(mockAccept).not.toHaveBeenCalled()
      expect(s.subRetrieve).not.toHaveBeenCalled()
    })

    it('el conciliador aún dice pendiente pero su última factura ya está pagada → 409 SIN_COBRO_PENDIENTE, sin cotizar ni comprar', async () => {
      avisoViejo()
      mockReconcile.mockResolvedValue({ status: 'RENEWAL_PENDING' })
      s.subRetrieve.mockResolvedValue({ id: 'sub_ren', latest_invoice: factura('in_ren', { status: 'paid' }) })
      await expect(pagarAhora(VENUE, STAFF, 'llave-h3-b')).rejects.toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
      await expect(pagarAhoraLoAceptaria(VENUE, new Date())).resolves.toBe(false)
      expect(mockQuote).not.toHaveBeenCalled()
      expect(mockAccept).not.toHaveBeenCalled()
    })
  })

  it('con el plan todavía cubierto no hay nada que pagar → 409 SIN_COBRO_PENDIENTE', async () => {
    mockFin.mockResolvedValue(new Date(Date.now() + 5 * DIA))
    await expect(pagarAhora(VENUE, STAFF, 'llave-cubierto')).rejects.toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('sin apunte en FALLO ni renovación pendiente → 409 SIN_COBRO_PENDIENTE que manda a «Pagar con tarjeta»', async () => {
    apuntes = []
    const e = await pagarAhora(VENUE, STAFF, 'llave-nada').catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'SIN_COBRO_PENDIENTE' })
    expect(e.message).toMatch(/Pagar con tarjeta/)
  })

  it('el cobro automático está por correr o corriendo (PENDIENTE, COBRANDO) → 409 COBRO_EN_CURSO, sin tocar su compra', async () => {
    for (const estado of ['PENDIENTE', 'COBRANDO']) {
      apuntes = [apunte({ estado })]
      await expect(pagarAhora(VENUE, STAFF, `llave-${estado}`)).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    }
    expect(mockCerrar).not.toHaveBeenCalled()
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('al cerrar la compra anterior Stripe dice que ya se pagó → 409 PURCHASE_ALREADY_COMPLETED (se entrega, no se cobra otra)', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { status: 'paid' }))
    mockCerrar.mockResolvedValue('ENTREGADA')
    await expect(pagarAhora(VENUE, STAFF, 'llave-pagada')).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ALREADY_COMPLETED' })
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('la compra anterior sigue en proceso en Stripe → 409 COBRO_EN_CURSO, sin cotizar', async () => {
    s.invRetrieve.mockImplementation(async (id: string) => factura(id, { status: 'void' }))
    mockCerrar.mockResolvedValue('EN_PROCESO')
    await expect(pagarAhora(VENUE, STAFF, 'llave-proceso')).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(mockQuote).not.toHaveBeenCalled()
  })

  it('otra compra viva del negocio: la barrera de compras en curso niega la aceptación → 409 HYBRID_PURCHASE_IN_PROGRESS', async () => {
    compras = [automatica({ status: 'EXPIRED' })]
    mockAccept.mockRejectedValueOnce(
      new ConflictError('Ya hay una compra pendiente. Retoma ese intento para confirmar su resultado.', 'HYBRID_PURCHASE_IN_PROGRESS', {
        purchaseId: 'hp_e2',
      }),
    )
    await expect(pagarAhora(VENUE, STAFF, 'llave-barrera')).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_PURCHASE_IN_PROGRESS',
    })
  })

  it('día 3 contra el corte: el plazo vence entre la lectura y el candado → FUERA_DE_PLAZO y nada queda aceptado', async () => {
    compras = [automatica({ status: 'EXPIRED' })]
    mockFin.mockResolvedValueOnce(FIN).mockResolvedValue(new Date(Date.now() - 3 * DIA - 1))
    await expect(pagarAhora(VENUE, STAFF, 'llave-corte-1')).rejects.toMatchObject({ statusCode: 409, code: 'FUERA_DE_PLAZO' })
    expect(compras.some(c => c.clientKey === 'llave-corte-1')).toBe(false)
    expect(auditoria()).toHaveLength(0)
    // Lo leído dentro de la aceptación, con su transacción.
    expect(mockFin).toHaveBeenLastCalledWith(VENUE, expect.any(Date), prismaMock)
  })

  it('día 3 contra el corte: el barrido ya pasó el apunte a VENCIDO → 409 y nada queda aceptado', async () => {
    compras = [automatica({ status: 'EXPIRED' })]
    mockQuote.mockImplementationOnce(async () => {
      apuntes[0].estado = 'VENCIDO'
      apuntes[0].revision++
      return { id: 'hp_1', quoteHash: HASH }
    })
    await expect(pagarAhora(VENUE, STAFF, 'llave-corte-2')).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_QUOTE_STALE' })
    expect(compras.some(c => c.clientKey === 'llave-corte-2')).toBe(false)
    expect(auditoria()).toHaveLength(0)
  })

  // Codex b1e r2 (pendiente): la compra del apunte se lee con el negocio, como toda lectura de la compra.
  it('esDeEsteCiclo lee la compra del apunte sólo en su negocio: la de otro negocio no cuenta', async () => {
    compras = [automatica({ venueId: 'cotro' })]
    const viejo = { purchaseId: 'hp_auto', updatedAt: new Date(FIN.getTime() - 60_000) }
    expect(await esDeEsteCiclo(VENUE, viejo, FIN)).toBe(false)
    compras = [automatica()]
    expect(await esDeEsteCiclo(VENUE, viejo, FIN)).toBe(true)
    expect(prismaMock.hybridPurchase.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'hp_auto', venueId: VENUE },
      select: { acceptedAt: true },
    })
  })
})
