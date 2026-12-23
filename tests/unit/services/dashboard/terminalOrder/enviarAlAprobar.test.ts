/**
 * La terminal se vende desde el día 1 y se envía cuando el negocio ya puede cobrar (hz:7ec64f51:D2; founder, 23-dic-2026).
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    terminalOrder: { findUnique: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    terminal: { findFirst: jest.fn(), createMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    moneyAnomaly: { findMany: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))
const pagoConfirmado = jest.fn()
const pedirSeries = jest.fn()
const enviada = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendTerminalOrderPaymentConfirmed: (...a: unknown[]) => pagoConfirmado(...a),
    sendTerminalOrderSerialAssignmentRequest: (...a: unknown[]) => pedirSeries(...a),
    sendTerminalOrderTerminalsShipped: (...a: unknown[]) => enviada(...a),
  },
}))
const cuentaDeCobro = jest.fn()
jest.mock('@/services/organization-payment-config.service', () => ({ getEffectivePaymentConfig: (...a: unknown[]) => cuentaDeCobro(...a) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
const intento = jest.fn()
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn(() => ({ paymentIntents: { retrieve: (...a: unknown[]) => intento(...a) } })),
}))

import prisma from '@/utils/prismaClient'
import {
  assignSerials,
  avisarPagoAprobado,
  avisarPedidosPorEnviar,
  markShipped,
} from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { handleTerminalOrderCheckoutCompleted } from '@/services/stripe-webhooks/terminalOrderCheckoutCompleted.handler'

const db = prisma as any
const PEDIDO: any = {
  id: 'ord_1',
  orderNumber: 'AVO-0001',
  venueId: 'v1',
  paymentMethod: 'CARD_STRIPE',
  paymentStatus: 'PAID',
  fulfillmentStatus: 'AWAITING_SERIALS',
  stripePaymentIntentId: 'pi_1',
  createdById: 'staff_1',
  totalCents: 464_000,
  currency: 'MXN',
  items: [{ id: 'oi_1', brand: 'PAX', model: 'A910S', productName: 'PAX A910S', quantity: 1, unitPriceCents: 400_000 }],
}
const SERIES = { orderId: 'ord_1', assignedBy: 'x', items: [{ orderItemId: 'oi_1', units: [{ name: 'Caja', serial: 'S-1' }] }] }

beforeAll(() => {
  process.env.TERMINAL_ORDER_TOKEN_SECRET = 'test-secret-32chars-min-required-x'
})
beforeEach(() => {
  jest.resetAllMocks()
  db.terminalOrder.findUnique.mockResolvedValue(PEDIDO)
  db.venue.findUnique.mockResolvedValue({ kycStatus: 'NOT_SUBMITTED', slug: 'mi-negocio' })
  cuentaDeCobro.mockResolvedValue(null)
  db.moneyAnomaly.findMany.mockResolvedValue([])
  db.staffVenue.findFirst.mockResolvedValue({ id: 'sv_1' })
  intento.mockResolvedValue({ status: 'succeeded', latest_charge: { id: 'ch_1', refunded: false, disputed: false } })
  db.$transaction.mockResolvedValue({ ...PEDIDO, fulfillmentStatus: 'SERIALS_ASSIGNED', terminals: [] })
})

describe('asignar series (lo que hace salir la terminal)', () => {
  it.each(['NOT_SUBMITTED', 'PENDING_REVIEW', 'IN_REVIEW', 'REJECTED'])(
    'con documentos %s no se puede, y dice por qué',
    async kycStatus => {
      db.venue.findUnique.mockResolvedValue({ kycStatus })
      await expect(assignSerials(SERIES)).rejects.toThrow(/todavía no tiene aprobados sus documentos/)
      expect(db.$transaction).not.toHaveBeenCalled()
      expect(enviada).not.toHaveBeenCalled()
    },
  )

  it('con los documentos aprobados sí', async () => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED' })
    await assignSerials(SERIES)
    expect(db.$transaction).toHaveBeenCalledTimes(1)
  })

  it('una sucursal que ya cobra (cuenta propia o de su organización) tampoco se frena', async () => {
    cuentaDeCobro.mockResolvedValue({ source: 'organization' })
    await assignSerials(SERIES)
    expect(db.$transaction).toHaveBeenCalledTimes(1)
  })
})

describe('entre asignar y enviar', () => {
  const ASIGNADO = { ...PEDIDO, fulfillmentStatus: 'SERIALS_ASSIGNED' }
  const envio = { orderId: 'ord_1', trackingNumber: 'T1', carrier: 'DHL' }
  beforeEach(() => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED' })
    db.terminalOrder.findUnique.mockResolvedValue(ASIGNADO)
    db.terminalOrder.updateMany.mockResolvedValue({ count: 1 })
    db.terminalOrder.update.mockResolvedValue({ id: 'ord_1' })
    db.$transaction.mockImplementation((cb: any) => cb(db))
  })

  it('si se devolvió el dinero, no se marca enviada y el pedido queda cancelado', async () => {
    intento.mockResolvedValue({ status: 'succeeded', latest_charge: { id: 'ch_1', refunded: true } })
    await expect(markShipped(envio)).rejects.toThrow(/ya se devolvió/)
    expect(db.terminalOrder.updateMany.mock.calls[0][0].data).toMatchObject({ paymentStatus: 'REFUNDED', fulfillmentStatus: 'CANCELLED' })
    expect(db.terminalOrder.update).not.toHaveBeenCalled()
  })

  it('un pedido ya reembolsado tampoco', async () => {
    db.terminalOrder.findUnique.mockResolvedValue({ ...ASIGNADO, paymentStatus: 'REFUNDED' })
    await expect(markShipped(envio)).rejects.toThrow(/no está pagado/)
  })

  it('dos personas asignan a la vez: la segunda lee que el pedido cambió, no un error de la base', async () => {
    db.terminalOrder.findUnique.mockResolvedValue(PEDIDO)
    db.$transaction.mockRejectedValue(Object.assign(new Error('No record was found for an update.'), { code: 'P2025' }))
    await expect(assignSerials(SERIES)).rejects.toThrow('El pedido cambió mientras lo trabajabas. Ábrelo otra vez para ver cómo quedó.')
  })

  it('si sigue en pie, sí; y sólo si nadie lo cambió entretanto', async () => {
    await markShipped(envio)
    expect(db.terminalOrder.update.mock.calls[0][0].where).toEqual({
      id: 'ord_1',
      paymentStatus: 'PAID',
      fulfillmentStatus: 'SERIALS_ASSIGNED',
    })
    // Si tenía un caso «no se ha enviado», se cierra con el envío.
    expect(db.moneyAnomaly.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ category: 'TERMINAL_PAID_NOT_SHIPPED', resolvedAt: null }),
      data: expect.objectContaining({ resolutionKind: 'EXPLICADO', resolution: 'La terminal ya se envió (DHL T1)', resolvedBy: 'SYSTEM' }),
    })
  })
})

describe('pago confirmado', () => {
  it('sin documentos aprobados, los dos correos lo dicen', async () => {
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pagoConfirmado.mock.calls[0][0].subirDocumentosUrl).toMatch(/\/venues\/mi-negocio\/activar-cobros$/)
    expect(pedirSeries.mock.calls[0][0].esperaDocumentos).toBe(true)
  })

  it('a quien compró sin ser dueño ni administrador lo lleva a su pedido: «Activar mis cobros» no le abre', async () => {
    db.staffVenue.findFirst.mockResolvedValue(null)
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pagoConfirmado.mock.calls[0][0].subirDocumentosUrl).toMatch(/\/tpv\/orders\/ord_1$/)
  })

  it('con documentos aprobados, como siempre', async () => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', slug: 'mi-negocio' })
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pagoConfirmado.mock.calls[0][0].subirDocumentosUrl).toBeUndefined()
    expect(pedirSeries.mock.calls[0][0].esperaDocumentos).toBe(false)
  })

  it('si compra con los documentos ya aprobados, el equipo sabe si todavía no tiene cuenta de cobro', async () => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', slug: 'mi-negocio' })
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pedirSeries.mock.calls[0][0].sinCuenta).toBe(true)
    cuentaDeCobro.mockResolvedValue({ source: 'venue' })
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pedirSeries.mock.calls[1][0].sinCuenta).toBe(false)
  })

  it('si no se pudo leer el negocio, los correos salen igual (el freno sigue en asignar series)', async () => {
    db.venue.findUnique.mockRejectedValue(new Error('base caída'))
    await avisarPagoAprobado(PEDIDO, PEDIDO.items, 'tok')
    expect(pagoConfirmado).toHaveBeenCalledTimes(1)
    expect(pedirSeries).toHaveBeenCalledTimes(1)
  })
})

describe('al aprobar los documentos', () => {
  beforeEach(() => db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', status: 'ACTIVE', slug: 'mi-negocio' }))

  it('el correo dice si todavía no tiene cuenta de cobro', async () => {
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO])
    await avisarPedidosPorEnviar('v1')
    expect(pedirSeries.mock.calls[0][0]).toMatchObject({ sinCuenta: true, noEnviar: undefined })
    cuentaDeCobro.mockResolvedValue({ source: 'venue' })
    await avisarPedidosPorEnviar('v1')
    expect(pedirSeries.mock.calls[1][0].sinCuenta).toBe(false)
  })

  it('negocio suspendido: avisa, pero dice que no la envíe', async () => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', status: 'SUSPENDED' })
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO])
    await avisarPedidosPorEnviar('v1')
    expect(pedirSeries.mock.calls[0][0].noEnviar).toMatch(/suspendido o cerrado/)
  })

  it('de uno que ya se devolvió en Stripe no sale correo', async () => {
    intento.mockResolvedValue({ status: 'succeeded', latest_charge: { id: 'ch_1', refunded: true } })
    db.terminalOrder.updateMany.mockResolvedValue({ count: 1 })
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO])
    await avisarPedidosPorEnviar('v1')
    expect(pedirSeries).not.toHaveBeenCalled()
  })

  it('si Stripe no contesta, el correo sale igual (asignar series lo vuelve a preguntar)', async () => {
    intento.mockRejectedValue(new Error('timeout'))
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO])
    await avisarPedidosPorEnviar('v1')
    expect(pedirSeries).toHaveBeenCalledTimes(1)
  })

  it('avisa al equipo de cada pedido pagado que esperaba, con una liga nueva', async () => {
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO, { ...PEDIDO, id: 'ord_2' }])
    await avisarPedidosPorEnviar('v1')
    expect(db.terminalOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' } }),
    )
    expect(pedirSeries).toHaveBeenCalledTimes(2)
    expect(pedirSeries.mock.calls[0][0]).toMatchObject({ documentosAprobados: true })
    expect(pedirSeries.mock.calls[0][0].serialAssignmentUrl).toMatch(/ord_1\/assign-serials\?token=.+/)
  })

  it('nunca tumba la aprobación: ni si falla la base, ni si falla un correo', async () => {
    db.terminalOrder.findMany.mockRejectedValueOnce(new Error('x'))
    await expect(avisarPedidosPorEnviar('v1')).resolves.toBeUndefined()
    db.terminalOrder.findMany.mockResolvedValue([PEDIDO, { ...PEDIDO, id: 'ord_2' }])
    pedirSeries.mockRejectedValueOnce(new Error('correo caído'))
    await expect(avisarPedidosPorEnviar('v1')).resolves.toBeUndefined()
    expect(pedirSeries).toHaveBeenCalledTimes(2)
  })
})

describe('un pedido ya reembolsado', () => {
  it('un «pago completado» repetido no revive un pedido reembolsado', async () => {
    db.terminalOrder.findUnique.mockResolvedValue({ ...PEDIDO, paymentStatus: 'REFUNDED', fulfillmentStatus: 'CANCELLED' })
    await handleTerminalOrderCheckoutCompleted({ id: 'cs_1', payment_intent: 'pi_1', metadata: { terminalOrderId: 'ord_1' } } as any)
    expect(db.terminalOrder.update).not.toHaveBeenCalled()
    expect(pagoConfirmado).not.toHaveBeenCalled()
  })
})
