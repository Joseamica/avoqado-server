/**
 * D4 + D6 (5-nov-2026) — la gracia de cobranza, v4.
 *
 * Founder (5-nov): primer cobro fallido después de una prueba = 4 días; quien ya pagó antes = 7; nuevo sin prueba =
 * suspensión al instante. Antes: la factura de $0 de la prueba contaba como «ya pagó» (7 días), la fecha salía del reloj
 * (reprocesar el aviso la movía) y, tras una prueba, la gracia no daba acceso porque la prueba ya había vencido. El corte es
 * exacto por fecha (`endDate` = fin de la gracia) para los dos: desde el 21-dic-2026 también para quien ya pagaba, porque el 4.º
 * intento de Stripe, que era quien lo cortaba, cae a las ~3 semanas.
 * Diseño y rondas de Codex: docs/audit/2026-11-05-acceso-durante-la-cobranza/.
 */
const mockInvoicesList = jest.fn()
const mockInvoicesRetrieve = jest.fn()
const mockSubRetrieve = jest.fn()
const mockSubUpdate = jest.fn()
const mockSubList = jest.fn()
const mockPiUpdate = jest.fn()
const mockInvoiceUpdate = jest.fn()
const mockInvoiceVoid = jest.fn()
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    invoices: {
      list: (...a: unknown[]) => mockInvoicesList(...a),
      retrieve: (...a: unknown[]) => mockInvoicesRetrieve(...a),
      update: (...a: unknown[]) => mockInvoiceUpdate(...a),
      voidInvoice: (...a: unknown[]) => mockInvoiceVoid(...a),
    },
    subscriptions: {
      retrieve: (...a: unknown[]) => mockSubRetrieve(...a),
      update: (...a: unknown[]) => mockSubUpdate(...a),
      list: (...a: unknown[]) => mockSubList(...a),
    },
    paymentIntents: { update: (...a: unknown[]) => mockPiUpdate(...a) },
    billingPortal: { sessions: { create: jest.fn().mockResolvedValue({ url: 'https://portal.test' }) } },
  })),
)
jest.mock('@/services/access/planNotification.service', () => ({
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue({ email: 'dueno@cafe.mx', locale: 'es' }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
import emailService from '@/services/email.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { prismaMock } from '../../__helpers__/setup'
import {
  anularLoQueQuedoSinPagar,
  asegurarElCorteDeLaDeuda,
  cobrarConLaPredeterminada,
  createCustomerPortalSession,
  handlePaymentFailure,
  historialDePago,
  reintentarLaDeudaSola,
  suspenderPorGraciaVencida,
} from '@/services/stripe.service'

const DIA = 86_400_000
const FINALIZADA = new Date('2026-11-18T04:40:00Z') // la factura del primer cobro real se finalizó aquí
const factura = (over: Record<string, unknown> = {}) => ({
  id: 'in_1',
  status: 'open',
  created: Math.floor((FINALIZADA.getTime() - 3600_000) / 1000),
  status_transitions: { finalized_at: Math.floor(FINALIZADA.getTime() / 1000) },
  ...over,
})
const pagada = (amount_paid: number) => ({ id: `in_p${amount_paid}`, amount_paid, status: 'paid' })
const fila = (over: Record<string, unknown> = {}) => ({
  id: 'vf1',
  venueId: 'v1',
  updatedAt: new Date('2026-11-18T04:41:00Z'),
  active: true,
  suspendedAt: null,
  endDate: new Date('2026-11-18T03:38:51Z'),
  gracePeriodEndsAt: null,
  paymentFailureCount: 0,
  stripeSubscriptionId: 'sub_1',
  venue: { id: 'v1', name: 'FriedBros', slug: 'friedbros', stripeCustomerId: 'cus_1', organization: { email: 'org@x.mx' } },
  feature: { name: 'Plan Premium', code: 'PLAN_PREMIUM' },
  ...over,
})
/** `invoices.list` contesta según lo que se pide: las pagadas (historial) o las abiertas (la deuda del periodo). */
let pagadas: any[] = []
let abiertas: any[] = []
const listar = (q: any) => Promise.resolve({ data: q.status === 'paid' ? pagadas : abiertas, has_more: false })
const datos = (i = 0) => prismaMock.venueFeature.updateMany.mock.calls[i]?.[0]?.data as Record<string, any> | undefined
const INVOICE = { invoiceId: 'in_1', amountDue: 169900, currency: 'mxn' }

beforeEach(() => {
  jest.clearAllMocks()
  pagadas = []
  abiertas = [factura()]
  mockInvoicesList.mockReset().mockImplementation(listar)
  mockInvoicesRetrieve.mockReset().mockResolvedValue(factura())
  mockSubRetrieve.mockReset().mockResolvedValue({ id: 'sub_1', status: 'past_due', items: { data: [] } })
  mockSubUpdate.mockReset().mockResolvedValue({})
  mockPiUpdate.mockReset().mockResolvedValue({})
  prismaMock.venueFeature.findFirst.mockResolvedValue(fila() as never)
  prismaMock.venueFeature.updateMany.mockReset().mockResolvedValue({ count: 1 } as never)
  jest.spyOn(emailService, 'sendPaymentFailedEmail').mockResolvedValue(true)
  jest.spyOn(emailService, 'sendSubscriptionSuspendedEmail').mockResolvedValue(true)
})

describe('historialDePago — de dónde viene el negocio', () => {
  it.each([
    ['ya pagó con dinero alguna vez → RECURRENTE', [pagada(0), pagada(115884)], undefined, 'RECURRENTE'],
    ['🔴 sólo la factura de $0 de la prueba → TRAS_PRUEBA (antes contaba como «ya pagó»)', [pagada(0)], undefined, 'TRAS_PRUEBA'],
    ['ninguna factura pagada → NUEVO', [], undefined, 'NUEVO'],
    [
      'más facturas de las que se leen y ninguna con dinero → RECURRENTE (no se puede probar que nunca pagó)',
      [pagada(0)],
      true,
      'RECURRENTE',
    ],
  ])('%s', async (_c, data, has_more, esperado) => {
    mockInvoicesList.mockResolvedValue({ data, has_more })
    await expect(historialDePago('sub_1')).resolves.toBe(esperado)
    expect(mockInvoicesList).toHaveBeenCalledWith({ subscription: 'sub_1', status: 'paid', limit: 100 })
  })

  it('🔴 codex r4 #3: si Stripe no contesta, LANZA (antes daba 7 días a quien venía de una prueba; el reproceso clasifica bien)', async () => {
    mockInvoicesList.mockRejectedValue(new Error('Stripe 503'))
    await expect(historialDePago('sub_1')).rejects.toThrow('Stripe 503')
  })
})

describe('primer fallo: la gracia se ancla a la factura que falló', () => {
  it('🔴 D6: tras una prueba → 4 días desde que se FINALIZÓ la factura, y el vencimiento pasa al fin de la gracia', async () => {
    pagadas = [pagada(0)]
    await handlePaymentFailure('sub_1', 1, INVOICE)
    const fin = new Date(FINALIZADA.getTime() + 4 * DIA)
    expect(datos()).toMatchObject({ gracePeriodEndsAt: fin, endDate: fin, paymentFailureCount: 1 })
    expect(datos()?.suspendedAt).toBeUndefined()
    expect(datos()?.active).toBeUndefined()
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PLAN_PAYMENT_GRACE_STARTED', venueId: 'v1' }))
  })

  it('🔴 ya pagó antes → 7 días EXACTOS desde la finalización: el vencimiento pasa al fin de la gracia (antes usaba ~3 semanas)', async () => {
    pagadas = [pagada(169900)]
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: null }) as never)
    await handlePaymentFailure('sub_1', 1, INVOICE)
    const fin = new Date(FINALIZADA.getTime() + 7 * DIA)
    expect(datos()).toMatchObject({ gracePeriodEndsAt: fin, endDate: fin })
    expect(datos()).not.toHaveProperty('suspendedAt')
  })

  it('REGRESIÓN: nuevo sin prueba → suspensión al instante, sin gracia', async () => {
    pagadas = []
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos()).toMatchObject({ gracePeriodEndsAt: null, active: false, suspendedAt: expect.any(Date) })
  })

  it('sin `finalized_at` se ancla a la creación de la factura', async () => {
    pagadas = [pagada(0)]
    mockInvoicesRetrieve.mockResolvedValue(factura({ status_transitions: {} }))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos()?.gracePeriodEndsAt).toEqual(new Date(FINALIZADA.getTime() - 3600_000 + 4 * DIA))
  })

  it('🔴 Codex D6 r2 #1: reprocesar el MISMO aviso escribe la MISMA fecha (no la recorre)', async () => {
    pagadas = [pagada(0)]
    await handlePaymentFailure('sub_1', 1, INVOICE)
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos(1)?.gracePeriodEndsAt).toEqual(datos(0)?.gracePeriodEndsAt)
  })

  it.each(['paid', 'void'])(
    '🔴 aviso ATRASADO: la factura ya está «%s» y la fila no trae marcas suyas → no escribe ni manda correo',
    async status => {
      mockInvoicesRetrieve.mockResolvedValue(factura({ status }))
      await handlePaymentFailure('sub_1', 1, INVOICE)
      expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
      expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
    },
  )

  it('🔴 codex r5 #1: reproceso de una factura YA PAGADA que dejó su corte de 4 días → lo quita (convergente, sin «deshacer»)', async () => {
    const fin = new Date(FINALIZADA.getTime() + 4 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: fin, gracePeriodEndsAt: fin, paymentFailureCount: 1 }) as never)
    mockInvoicesRetrieve.mockResolvedValue(factura({ status: 'paid' }))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(prismaMock.venueFeature.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: 'vf1', gracePeriodEndsAt: fin, endDate: fin },
      data: { gracePeriodEndsAt: null, paymentFailureCount: 0, endDate: null },
    })
    expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
  })

  it('reproceso de una factura pagada con la gracia de 7 días de quien ya pagaba → quita la gracia; el vencimiento no se toca', async () => {
    const fin = new Date(FINALIZADA.getTime() + 7 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: null, gracePeriodEndsAt: fin }) as never)
    mockInvoicesRetrieve.mockResolvedValue(factura({ status: 'paid' }))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    const w = prismaMock.venueFeature.updateMany.mock.calls[0]?.[0] as any
    expect(w).toMatchObject({ where: { id: 'vf1', gracePeriodEndsAt: fin }, data: { gracePeriodEndsAt: null, paymentFailureCount: 0 } })
    expect(w.data).not.toHaveProperty('endDate')
  })

  it('una factura ANULADA no quita el corte (no hubo pago): no escribe', async () => {
    const fin = new Date(FINALIZADA.getTime() + 4 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: fin, gracePeriodEndsAt: fin }) as never)
    mockInvoicesRetrieve.mockResolvedValue(factura({ status: 'void' }))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 codex r1 #7: `uncollectible` sigue siendo deuda → sí abre la gracia', async () => {
    mockInvoicesRetrieve.mockResolvedValue(factura({ status: 'uncollectible' }))
    pagadas = [pagada(169900)]
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos()?.gracePeriodEndsAt).toEqual(new Date(FINALIZADA.getTime() + 7 * DIA))
  })

  it('🔴 codex r1 #1: si la factura se pagó MIENTRAS se escribía, quita su propia marca (CAS) y no manda correo', async () => {
    pagadas = [pagada(0)]
    mockInvoicesRetrieve.mockResolvedValueOnce(factura()).mockResolvedValueOnce(factura({ status: 'paid' }))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    const fin = new Date(FINALIZADA.getTime() + 4 * DIA)
    const limpiar = prismaMock.venueFeature.updateMany.mock.calls[1]?.[0] as any
    expect(limpiar).toMatchObject({
      where: { id: 'vf1', gracePeriodEndsAt: fin, endDate: fin },
      data: { gracePeriodEndsAt: null, paymentFailureCount: 0, endDate: null },
    })
    expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
  })

  it('si Stripe no contesta la factura, lanza (el aviso queda FAILED y se reintenta) sin escribir', async () => {
    mockInvoicesRetrieve.mockRejectedValue(new Error('Stripe 503'))
    await expect(handlePaymentFailure('sub_1', 1, INVOICE)).rejects.toThrow('Stripe 503')
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 codex r4 #3: si falla el historial, no escribe nada (el aviso queda FAILED y se reintenta)', async () => {
    mockInvoicesList.mockRejectedValue(new Error('Stripe 503'))
    await expect(handlePaymentFailure('sub_1', 1, INVOICE)).rejects.toThrow('Stripe 503')
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 codex r4 #2 / r5 #2: si falla la consulta POSTERIOR, lanza SIN deshacer (no pisa a otro reproceso); el reintento converge', async () => {
    pagadas = [pagada(0)]
    mockInvoicesRetrieve.mockResolvedValueOnce(factura()).mockRejectedValueOnce(new Error('Stripe 503'))
    await expect(handlePaymentFailure('sub_1', 1, INVOICE)).rejects.toThrow('Stripe 503')
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledTimes(1)
    expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
  })

  it.each([2, 3])('REGRESIÓN: con la gracia ya puesta, el intento %s sólo lleva el contador', async intento => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ gracePeriodEndsAt: new Date(Date.now() + DIA) }) as never)
    await handlePaymentFailure('sub_1', intento, INVOICE)
    expect(datos()).toEqual({ lastPaymentAttempt: expect.any(Date), paymentFailureCount: intento })
  })

  it.each([2, 3])('🔴 Codex cobranza r1 #4: se perdió el primer aviso → el intento %s pone la MISMA fecha de gracia', async intento => {
    pagadas = [pagada(169900)]
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: null }) as never)
    await handlePaymentFailure('sub_1', intento, INVOICE)
    const fin = new Date(FINALIZADA.getTime() + 7 * DIA)
    expect(datos()).toMatchObject({ gracePeriodEndsAt: fin, endDate: fin, paymentFailureCount: intento })
  })

  it.each([
    ['canceló debiendo y le rechazan un pago a mano → no sale «intentaremos cobrar nuevamente»', 1, 0],
    ['primer aviso de quien no tiene tarjeta (Stripe tampoco reintenta) → sí se le avisa', 0, 1],
  ])('🔴 Codex cobranza r2 #5: %s', async (_caso, yaContados, correos) => {
    mockInvoicesRetrieve.mockResolvedValue(factura({ auto_advance: false }))
    prismaMock.venueFeature.findFirst.mockResolvedValue(
      fila({ paymentFailureCount: yaContados, gracePeriodEndsAt: new Date(Date.now() + DIA) }) as never,
    )
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledTimes(correos)
  })

  it('🔴 un segundo aviso atrasado, con la factura ya pagada → ni escribe ni manda correo', async () => {
    mockInvoicesRetrieve.mockResolvedValue(factura({ status: 'paid' }))
    await handlePaymentFailure('sub_1', 2, INVOICE)
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
  })

  // En producción el 2.º intento cae el día 8: el correo decía «si el próximo intento también falla, tu suscripción será cancelada».
  it.each([
    ['ya suspendida', { active: false, suspendedAt: new Date() }],
    ['vencida la gracia, todavía sin suspender', { endDate: new Date(Date.now() - DIA), gracePeriodEndsAt: new Date(Date.now() - DIA) }],
  ])('🔴 Codex cobranza r1 #10: %s → el 2.º intento no manda el correo de «cobro fallido»', async (_caso, over) => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila(over) as never)
    await handlePaymentFailure('sub_1', 2, INVOICE)
    expect(emailService.sendPaymentFailedEmail).not.toHaveBeenCalled()
  })
})

// hz:025bca09:D1 (founder: «lo que consideres mejor y que no sea un backfire»): una sesión nueva del portal de Stripe caduca a los
// 5 minutos si no se abre, y salta los permisos de facturación. Los correos de cobro llevan a «Plan y facturación», como los del plan.
describe('la liga de los correos de cobro lleva al panel, nunca a una sesión del portal de Stripe', () => {
  const PANEL = '/venues/friedbros/settings/billing/subscriptions'

  it('🔴 cobro rechazado, mientras conserva el plan', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ gracePeriodEndsAt: new Date(Date.now() + DIA) }) as never)
    await handlePaymentFailure('sub_1', 2, INVOICE)
    const enviado = (emailService.sendPaymentFailedEmail as jest.Mock).mock.calls[0][1]
    expect(enviado.billingPortalUrl).toContain(PANEL)
    expect(enviado.billingPortalUrl).not.toContain('portal.test')
  })

  it('🔴 suspensión (4.º intento)', async () => {
    const fin = new Date(Date.now() - 3 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: fin, gracePeriodEndsAt: fin }) as never)
    await handlePaymentFailure('sub_1', 4, INVOICE)
    const enviado = (emailService.sendSubscriptionSuspendedEmail as jest.Mock).mock.calls[0][1]
    expect(enviado.billingPortalUrl).toContain(PANEL)
    expect(enviado.billingPortalUrl).not.toContain('portal.test')
  })
})

describe('4.º intento: como hoy, con la fecha de baja correcta', () => {
  it('🔴 codex D6 r1 #5: suspende y el correo dice «bloqueado desde» el fin de su gracia y la baja 7 días después de HOY, no la misma noche', async () => {
    const fin = new Date(Date.now() - 3 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: fin, gracePeriodEndsAt: fin }) as never)
    await handlePaymentFailure('sub_1', 4, INVOICE)
    expect(datos()).toMatchObject({ active: false, suspendedAt: expect.any(Date) })
    expect(emailService.sendSubscriptionSuspendedEmail).toHaveBeenCalledWith(
      'dueno@cafe.mx',
      expect.objectContaining({ suspendedAt: fin, gracePeriodEndsAt: new Date((datos()!.suspendedAt as Date).getTime() + 7 * DIA) }),
    )
  })

  it('🔴 codex r4 #4: si la gracia todavía daba acceso, el correo dice «bloqueado desde» HOY, no desde la prueba vencida', async () => {
    const prueba = new Date(Date.now() - 5 * DIA)
    prismaMock.venueFeature.findFirst.mockResolvedValue(
      fila({ endDate: prueba, gracePeriodEndsAt: new Date(Date.now() + 2 * DIA) }) as never,
    )
    const antes = Date.now()
    await handlePaymentFailure('sub_1', 4, INVOICE)
    const enviado = (emailService.sendSubscriptionSuspendedEmail as jest.Mock).mock.calls[0][1]
    expect(enviado.suspendedAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('REGRESIÓN: quien ya pagaba se suspende en el 4.º intento aunque le queden días de gracia (como hoy)', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ endDate: null, gracePeriodEndsAt: new Date(Date.now() + DIA) }) as never)
    await handlePaymentFailure('sub_1', 4, INVOICE)
    expect(datos()).toMatchObject({ active: false, suspendedAt: expect.any(Date) })
  })

  it('🔴 hz:126035cb:D25: el aviso del 4.º intento llega cuando ya la había cancelado → suspende sin correo', async () => {
    mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status: 'past_due', cancel_at_period_end: true, items: { data: [] } })
    await handlePaymentFailure('sub_1', 4, INVOICE)
    expect(datos()).toMatchObject({ active: false, suspendedAt: expect.any(Date) })
    expect(emailService.sendSubscriptionSuspendedEmail).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: no suspende si Stripe ya está al corriente', async () => {
    mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status: 'active', items: { data: [] } })
    await handlePaymentFailure('sub_1', 4, INVOICE)
    expect(datos()?.suspendedAt).toBeUndefined()
  })
})

describe('ya suspendida por la fecha: un 4.º intento tardío no la vuelve a sellar', () => {
  it('🔴 ni mueve `suspendedAt` (correría la cancelación) ni manda otro correo', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(fila({ active: false, suspendedAt: new Date(Date.now() - 5 * DIA) }) as never)
    await handlePaymentFailure('sub_1', 4, INVOICE)
    expect(datos()).toEqual({ lastPaymentAttempt: expect.any(Date), paymentFailureCount: 4 })
    expect(emailService.sendSubscriptionSuspendedEmail).not.toHaveBeenCalled()
  })
})

// Medido en Stripe de prueba (21-dic-2026): sin esto, pagar con otra tarjeta dejaba la vieja en la suscripción y el mes siguiente fallaba.
describe('la tarjeta con la que paga se queda para el plan', () => {
  const EN_LA_SUSCRIPCION = { payment_settings: { save_default_payment_method: 'on_subscription' } }
  const EN_SU_COBRO = { setup_future_usage: 'off_session' }
  /** La factura de la renovación rechazada, con su cobro. */
  const porPagar = (cobro: string, over: Record<string, unknown> = {}) => ({
    id: `in_${cobro}`,
    status: 'open',
    confirmation_secret: { type: 'payment_intent', client_secret: `${cobro}_secret_x` },
    ...over,
  })
  const debe = (id: string, latest_invoice: unknown, over: Record<string, unknown> = {}) => ({
    id,
    status: 'past_due',
    items: { data: [] },
    latest_invoice,
    ...over,
  })

  it.each([1, 2, 3])('🔴 en el intento %s se le pide a Stripe que la guarde en la suscripción', async intento => {
    pagadas = [pagada(169900)]
    await handlePaymentFailure('sub_1', intento, INVOICE)
    expect(mockSubUpdate).toHaveBeenCalledWith('sub_1', EN_LA_SUSCRIPCION)
  })

  // Medido en Stripe de prueba (23-dic-2026): con una predeterminada en su cuenta, lo de la suscripción no basta.
  it('🔴 si su cuenta ya tiene una predeterminada no basta con eso: también se pide en el cobro de la factura abierta', async () => {
    pagadas = [pagada(169900)]
    mockSubRetrieve.mockResolvedValue(debe('sub_1', porPagar('pi_1')))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(mockSubRetrieve).toHaveBeenCalledWith('sub_1', { expand: ['latest_invoice.confirmation_secret'] })
    expect(mockSubUpdate.mock.calls).toEqual([['sub_1', EN_LA_SUSCRIPCION]])
    expect(mockPiUpdate.mock.calls).toEqual([['pi_1', EN_SU_COBRO]])
  })

  it('con la suscripción ya pidiéndolo no se repite, pero lo del cobro sí', async () => {
    pagadas = [pagada(169900)]
    mockSubRetrieve.mockResolvedValue(debe('sub_1', porPagar('pi_1'), EN_LA_SUSCRIPCION))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(mockSubUpdate).not.toHaveBeenCalled()
    expect(mockPiUpdate.mock.calls).toEqual([['pi_1', EN_SU_COBRO]])
  })

  it.each([
    ['su última factura ya está pagada', porPagar('pi_1', { status: 'paid' })],
    ['no tiene factura', null],
    ['su factura abierta no trae cobro', porPagar('pi_1', { confirmation_secret: null })],
  ])('%s → no se toca ningún cobro', async (_caso, factura) => {
    pagadas = [pagada(169900)]
    mockSubRetrieve.mockResolvedValue(debe('sub_1', factura))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(mockSubUpdate.mock.calls).toEqual([['sub_1', EN_LA_SUSCRIPCION]])
    expect(mockPiUpdate).not.toHaveBeenCalled()
  })

  it('🔴 si Stripe rechaza lo del cobro, la cobranza (gracia y correo) y la página de pagos siguen', async () => {
    pagadas = [pagada(169900)]
    mockSubRetrieve.mockResolvedValue(debe('sub_1', porPagar('pi_1')))
    mockSubList.mockResolvedValue({ data: [debe('sub_1', porPagar('pi_1'))] })
    mockPiUpdate.mockRejectedValue(new Error('Stripe 503'))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos()?.gracePeriodEndsAt).toEqual(expect.any(Date))
    expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledTimes(1)
    await expect(createCustomerPortalSession('cus_1', 'https://panel')).resolves.toBe('https://portal.test')
  })

  it('si Stripe lo rechaza, la cobranza sigue: gracia y correo', async () => {
    pagadas = [pagada(169900)]
    mockSubUpdate.mockRejectedValue(new Error('Stripe 503'))
    await handlePaymentFailure('sub_1', 1, INVOICE)
    expect(datos()?.gracePeriodEndsAt).toEqual(expect.any(Date))
    expect(emailService.sendPaymentFailedEmail).toHaveBeenCalledTimes(1)
  })

  it('🔴 al abrir «Actualizar método de pago» se vuelve a pedir: en la suscripción sólo si no lo trae, en su cobro siempre', async () => {
    mockSubList.mockResolvedValue({
      data: [
        debe('sub_1', porPagar('pi_1'), { payment_settings: { save_default_payment_method: 'off' } }),
        debe('sub_2', porPagar('pi_2'), EN_LA_SUSCRIPCION),
      ],
    })
    await expect(createCustomerPortalSession('cus_1', 'https://panel')).resolves.toBe('https://portal.test')
    expect(mockSubList).toHaveBeenCalledWith({
      customer: 'cus_1',
      status: 'past_due', // sólo las que deben
      limit: 100,
      expand: ['data.latest_invoice.confirmation_secret'],
    })
    expect(mockSubUpdate.mock.calls).toEqual([['sub_1', EN_LA_SUSCRIPCION]])
    expect(mockPiUpdate.mock.calls).toEqual([
      ['pi_1', EN_SU_COBRO],
      ['pi_2', EN_SU_COBRO],
    ])
  })

  it('debe dos y Stripe falla con la primera → a la segunda se le pide igual', async () => {
    mockSubList.mockResolvedValue({ data: [debe('sub_1', porPagar('pi_1')), debe('sub_2', porPagar('pi_2'))] })
    mockSubUpdate.mockRejectedValueOnce(new Error('Stripe 503'))
    await createCustomerPortalSession('cus_1', 'https://panel')
    expect(mockPiUpdate.mock.calls).toEqual([['pi_2', EN_SU_COBRO]])
  })

  it('si Stripe no contesta ese ajuste, la página de pagos se abre igual', async () => {
    mockSubList.mockRejectedValue(new Error('Stripe 503'))
    await expect(createCustomerPortalSession('cus_1', 'https://panel')).resolves.toBe('https://portal.test')
  })

  it('🔴 «Predeterminado» en el panel: la suscripción del plan suelta su tarjeta propia', async () => {
    await expect(cobrarConLaPredeterminada('sub_1')).resolves.toBe(true)
    expect(mockSubUpdate.mock.calls).toEqual([['sub_1', { default_payment_method: '' }]])
  })

  it('🔴 Codex cobranza r2 #2: su plan ya terminó en Stripe → no se toca (Stripe lo rechazaría y el botón fallaría)', async () => {
    mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status: 'canceled', items: { data: [] } })
    await expect(cobrarConLaPredeterminada('sub_1')).resolves.toBe(false)
    expect(mockSubUpdate).not.toHaveBeenCalled()
  })
})

describe('suspenderPorGraciaVencida — nadie usa el plan sin pagarlo, sin esperar al 4.º intento', () => {
  const vencida = (over: Record<string, unknown> = {}) => {
    const fin = new Date(Date.now() - 3600_000)
    return fila({ endDate: fin, gracePeriodEndsAt: fin, ...over })
  }
  const con = (f: unknown) => prismaMock.venueFeature.findUnique.mockResolvedValue(f as never)

  it.each(['past_due', 'unpaid'])(
    '🔴 gracia vencida y Stripe «%s» → suspende con CAS, lo registra y avisa con la fecha de baja',
    async status => {
      con(vencida())
      mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status, items: { data: [] } })
      await expect(suspenderPorGraciaVencida('vf1')).resolves.toBe(true)
      const w = prismaMock.venueFeature.updateMany.mock.calls[0][0] as any
      expect(w.where).toMatchObject({ id: 'vf1', updatedAt: fila().updatedAt })
      expect(w.data).toEqual({ suspendedAt: expect.any(Date), active: false })
      expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PLAN_SUSPENDED_FOR_NONPAYMENT', venueId: 'v1' }))
      const correo = (emailService.sendSubscriptionSuspendedEmail as jest.Mock).mock.calls[0][1]
      expect(correo.gracePeriodEndsAt).toEqual(new Date(w.data.suspendedAt.getTime() + 7 * DIA))
    },
  )

  // hz:126035cb:D25: al cancelar debiendo ya se le dijo que no se intentaría cobrar y hasta cuándo conserva su plan.
  it.each([
    ['al terminar su periodo', { cancel_at_period_end: true, cancel_at: 1800748081 }],
    ['en una fecha', { cancel_at_period_end: false, cancel_at: 1800748081 }],
  ])('🔴 ya la había cancelado (termina %s) → suspende y lo registra, sin pedirle que pague', async (_caso, cancelada) => {
    con(vencida())
    mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status: 'past_due', items: { data: [] }, ...cancelada })
    await expect(suspenderPorGraciaVencida('vf1')).resolves.toBe(true)
    expect(datos()).toEqual({ suspendedAt: expect.any(Date), active: false })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PLAN_SUSPENDED_FOR_NONPAYMENT' }))
    expect(emailService.sendSubscriptionSuspendedEmail).not.toHaveBeenCalled()
  })

  it.each(['active', 'trialing', 'canceled', 'incomplete', 'paused'])('Stripe «%s» → no suspende', async status => {
    con(vencida())
    mockSubRetrieve.mockResolvedValue({ id: 'sub_1', status, items: { data: [] } })
    await expect(suspenderPorGraciaVencida('vf1')).resolves.toBe(false)
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })

  it.each([
    ['la gracia sigue vigente', { endDate: new Date(Date.now() + DIA), gracePeriodEndsAt: new Date(Date.now() + DIA) }],
    ['ya pagó: sin gracia ni vencimiento', { endDate: null, gracePeriodEndsAt: null }],
    ['una prueba vencida sin cobro fallido', { gracePeriodEndsAt: null }],
    ['falló antes del cambio: sin vencimiento, la corta el 4.º intento', { endDate: null }],
    ['ya suspendida', { active: false, suspendedAt: new Date() }],
    ['sin suscripción', { stripeSubscriptionId: null }],
  ])('%s → no suspende ni pregunta a Stripe', async (_caso, over) => {
    con(vencida(over))
    await expect(suspenderPorGraciaVencida('vf1')).resolves.toBe(false)
    expect(mockSubRetrieve).not.toHaveBeenCalled()
  })

  it('🔴 el pago entró mientras se preguntaba (la fila cambió) → lanza sin avisar: la siguiente pasada relee', async () => {
    con(vencida())
    prismaMock.venueFeature.updateMany.mockResolvedValue({ count: 0 } as never)
    await expect(suspenderPorGraciaVencida('vf1')).rejects.toThrow('se reintentará')
    expect(emailService.sendSubscriptionSuspendedEmail).not.toHaveBeenCalled()
  })

  it('si Stripe no contesta, lanza sin escribir', async () => {
    con(vencida())
    mockSubRetrieve.mockRejectedValue(new Error('Stripe 503'))
    await expect(suspenderPorGraciaVencida('vf1')).rejects.toThrow('Stripe 503')
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })
})

// Codex cobranza r2 #1: cancelar apaga los reintentos de Stripe, así que el 4.º (el que cortaba el plan sin vencimiento) ya no llega.
describe('asegurarElCorteDeLaDeuda', () => {
  const MANANA = new Date(Date.now() + DIA)
  const con = (over: Record<string, unknown>) =>
    prismaMock.venueFeature.findUnique.mockResolvedValue({
      venueId: 'v1',
      stripeSubscriptionId: 'sub_1',
      paymentFailureCount: 0,
      active: true,
      suspendedAt: null,
      endDate: null,
      gracePeriodEndsAt: null,
      feature: { code: 'PLAN_PRO' },
      venue: { conContratosNuevos: false },
      ...over,
    } as never)

  it('🔴 sin vencimiento pero con gracia (falló antes del cambio) → vence con su gracia', async () => {
    con({ gracePeriodEndsAt: MANANA, paymentFailureCount: 2 })
    await expect(asegurarElCorteDeLaDeuda('vf_1')).resolves.toEqual(MANANA)
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledWith({
      where: { id: 'vf_1', active: true, suspendedAt: null, endDate: null },
      data: { endDate: MANANA, gracePeriodEndsAt: MANANA, paymentFailureCount: 2 },
    })
  })

  // Codex cobranza r3 #1: contar desde hoy prometía otra fecha que la del aviso, y al pagar no se quitaba (se compara con la factura).
  it.each([
    ['ya pagaba', [{ amount_paid: 169900 }], 7, null],
    // Codex cobranza r4 #1: la fila todavía trae el vencimiento de la PRUEBA.
    ['se le acabó la prueba', [{ amount_paid: 0 }], 4, new Date(Date.now() - 3_600_000)],
  ])(
    '🔴 cancela antes de que llegue el aviso del rechazo, %s → la MISMA fecha que pondría el aviso',
    async (_caso, pagadasAntes, dias, endDate) => {
      con({ endDate })
      mockInvoicesList.mockImplementation(async (q: { status: string }) =>
        q.status === 'open' ? { data: [factura()] } : { data: pagadasAntes, has_more: false },
      )
      const fin = new Date(FINALIZADA.getTime() + dias * DIA)
      await expect(asegurarElCorteDeLaDeuda('vf_1')).resolves.toEqual(fin)
      expect(datos()).toEqual({ endDate: fin, gracePeriodEndsAt: fin, paymentFailureCount: 1 })
      expect(prismaMock.venueFeature.updateMany.mock.calls[0][0]!.where).toMatchObject({ id: 'vf_1', endDate })
    },
  )

  it('la acaba de pagar en otra pestaña (ya no hay factura abierta) → no se le pone fecha de corte', async () => {
    con({})
    mockInvoicesList.mockResolvedValue({ data: [], has_more: false })
    await expect(asegurarElCorteDeLaDeuda('vf_1')).resolves.toBeNull()
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })

  it.each([
    ['ya tiene vencimiento', { endDate: MANANA }, MANANA],
    ['ya está suspendido', { active: false, suspendedAt: new Date() }, null],
  ])('%s → no se escribe nada', async (_caso, over, esperado) => {
    con(over)
    await expect(asegurarElCorteDeLaDeuda('vf_1')).resolves.toEqual(esperado)
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
  })
})

describe('lo que quedó sin pagar', () => {
  const paginas = (data: unknown[]) => ({ data, async *[Symbol.asyncIterator]() { yield* data } }) // prettier-ignore

  it.each([
    ['cancela debiendo → Stripe deja de intentarlo', false],
    ['se arrepiente → vuelve a intentarlo', true],
  ])('🔴 %s, sin anular nada (todavía la puede pagar)', async (_caso, reintentar) => {
    mockInvoicesList.mockImplementation(() => paginas([{ id: 'in_1' }]))
    await reintentarLaDeudaSola('sub_1', reintentar)
    expect(mockInvoicesList).toHaveBeenCalledWith({ subscription: 'sub_1', status: 'open', limit: 100 })
    expect(mockInvoiceUpdate.mock.calls).toEqual([['in_1', { auto_advance: reintentar }]])
    expect(mockInvoiceVoid).not.toHaveBeenCalled()
  })

  it('🔴 Codex cobranza r1 #1: ya cancelada en Stripe → anula lo abierto y lo incobrable (las dos se pueden pagar)', async () => {
    mockInvoicesList.mockImplementation((q: { status: string }) => paginas(q.status === 'open' ? [{ id: 'in_1' }] : [{ id: 'in_0' }]))
    await anularLoQueQuedoSinPagar('sub_1')
    expect(mockInvoiceVoid.mock.calls).toEqual([['in_1'], ['in_0']])
  })
})
