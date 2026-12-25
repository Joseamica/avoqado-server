/**
 * Lo que decide si una terminal pagada puede salir (hz:7ec64f51:D2, auditoría r1): se le pregunta a Stripe en el momento, porque el
 * aviso `charge.refunded` no está prendido en producción y porque una disputa tampoco llega.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    terminalOrder: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    moneyAnomaly: { findMany: jest.fn(), createMany: jest.fn(), updateMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}))
const intento = jest.fn()
const disputas = jest.fn()
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    paymentIntents: { retrieve: (...a: unknown[]) => intento(...a) },
    disputes: { list: (...a: unknown[]) => disputas(...a) },
  })),
}))
jest.mock('@/services/organization-payment-config.service', () => ({ getEffectivePaymentConfig: jest.fn().mockResolvedValue(null) }))
const bitacora = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => bitacora(...a) }))

import prisma from '@/utils/prismaClient'
import { porQueNoSale, revisarPagadosSinEnviar } from '@/services/dashboard/terminalOrder/puedeSalir'

const db = prisma as any
const PEDIDO: any = {
  id: 'ord_1',
  orderNumber: 'AVO-0001',
  venueId: 'v1',
  paymentMethod: 'CARD_STRIPE',
  paymentStatus: 'PAID',
  fulfillmentStatus: 'AWAITING_SERIALS',
  stripePaymentIntentId: 'pi_1',
  totalCents: 464_000,
  createdAt: new Date(),
}
const cobrado = (cargo = {}) => ({ status: 'succeeded', latest_charge: { id: 'ch_1', refunded: false, disputed: false, ...cargo } })
const hace = (dias: number) => new Date(Date.now() - dias * 24 * 60 * 60 * 1000)

beforeEach(() => {
  jest.clearAllMocks()
  db.$transaction.mockImplementation((cb: any) => cb(db))
  db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', status: 'ACTIVE' })
  db.moneyAnomaly.findMany.mockResolvedValue([])
  db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
  db.terminalOrder.updateMany.mockResolvedValue({ count: 1 })
  intento.mockResolvedValue(cobrado())
})

describe('porQueNoSale', () => {
  it('pagada, con documentos y sin devolución: puede salir', async () => {
    expect(await porQueNoSale(PEDIDO)).toBeNull()
  })

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])('negocio %s: no sale aunque tenga sus documentos aprobados', async status => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', status })
    expect((await porQueNoSale(PEDIDO))?.motivo).toMatch(/suspendido o cerrado/)
  })

  it('devuelta en Stripe: no sale, y el pedido queda reembolsado y cancelado', async () => {
    intento.mockResolvedValue(cobrado({ refunded: true }))
    expect(await porQueNoSale(PEDIDO)).toMatchObject({ devuelto: true, motivo: expect.stringMatching(/ya se devolvió/) })
    expect(db.terminalOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'ord_1', paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' },
      data: {
        paymentStatus: 'REFUNDED',
        fulfillmentStatus: 'CANCELLED',
        serialAssignmentToken: null,
        serialAssignmentTokenExpiresAt: null,
      },
    })
    expect(bitacora).toHaveBeenCalledWith(expect.objectContaining({ action: 'PEDIDO_TERMINAL_REEMBOLSADO', entityId: 'ord_1' }))
    // Su caso abierto se cierra en el mismo paso: ya no puede seguir diciendo «envíala» ni «devuelve el dinero».
    expect(db.moneyAnomaly.updateMany).toHaveBeenCalledWith({
      where: { category: 'TERMINAL_PAID_NOT_SHIPPED', stripeEventId: { startsWith: 'terminal-sin-enviar:ord_1:' }, resolvedAt: null },
      data: expect.objectContaining({ resolutionKind: 'DEVUELTO', resolvedBy: 'SYSTEM', resolvedAt: expect.any(Date) }),
    })
  })

  it('una devolución parcial no le quita su terminal', async () => {
    intento.mockResolvedValue(cobrado({ amount_refunded: 100 }))
    expect(await porQueNoSale(PEDIDO)).toBeNull()
  })

  it.each(['needs_response', 'under_review', 'lost', 'warning_needs_response', 'prevented'])('con una disputa %s no sale', async status => {
    intento.mockResolvedValue(cobrado({ disputed: true, amount: 464000 }))
    disputas.mockResolvedValue({ data: [{ status, amount: 100 }] }) // «lost» por una parte: lo decide una persona
    expect(await porQueNoSale(PEDIDO)).toMatchObject({ devuelto: false, motivo: expect.stringMatching(/banco/) })
    expect(db.terminalOrder.updateMany).not.toHaveBeenCalled()
  })

  it('una disputa perdida por todo el cobro es una devolución: el pedido se cancela solo', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true, amount: 464000 }))
    disputas.mockResolvedValue({ data: [{ status: 'lost', amount: 464000 }] })
    expect(await porQueNoSale(PEDIDO)).toMatchObject({ devuelto: true })
    expect(db.terminalOrder.updateMany).toHaveBeenCalledTimes(1)
    // También si una parte ya se le había devuelto y el banco le regresó el resto.
    intento.mockResolvedValue(cobrado({ disputed: true, amount: 464000, amount_refunded: 200000 }))
    disputas.mockResolvedValue({ data: [{ status: 'lost', amount: 264000 }] })
    expect(await porQueNoSale(PEDIDO)).toMatchObject({ devuelto: true })
  })

  it('perdida sólo en parte: pide devolver lo que falte, no «no devuelvas nada»', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true, amount: 464000 }))
    disputas.mockResolvedValue({ data: [{ status: 'lost', amount: 100000 }] })
    expect((await porQueNoSale(PEDIDO))?.motivo).toMatch(/una parte de este cobro. Devuélvele lo que falte/)
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(3) }])
    const { texto } = db.moneyAnomaly.createMany.mock.calls[0][0].data[0].observedState
    expect(texto).toMatch(/Al devolverlo, cierra este caso como «Devuelto»/)
    expect(texto).not.toMatch(/devuelve todo el dinero|No devuelvas/)
    // Con otra disputa viva, todavía no: el banco podría regresarle ese mismo dinero.
    disputas.mockResolvedValue({
      data: [
        { status: 'lost', amount: 100000 },
        { status: 'under_review', amount: 364000 },
      ],
    })
    expect((await porQueNoSale(PEDIDO))?.motivo).toMatch(/reclamó este cobro con su banco/)
  })

  it('una disputa ganada no la detiene', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true }))
    disputas.mockResolvedValue({ data: [{ status: 'won' }, { status: 'warning_closed' }] })
    expect(await porQueNoSale(PEDIDO)).toBeNull()
  })

  it.each([
    ['el dinero todavía no entra (OXXO o transferencia)', { status: 'processing', latest_charge: null }],
    ['el cobro no se completó', { status: 'requires_payment_method', latest_charge: null }],
  ])('%s: no sale', async (_caso, respuesta) => {
    intento.mockResolvedValue(respuesta)
    expect((await porQueNoSale(PEDIDO))?.motivo).toMatch(/no aparece cobrado/)
  })

  it('si Stripe no contesta no se adivina: lanza y pide intentar otra vez', async () => {
    intento.mockRejectedValue(new Error('timeout'))
    await expect(porQueNoSale(PEDIDO)).rejects.toThrow(/No pudimos comprobar con Stripe/)
  })

  it('SPEI: no le pregunta a Stripe; el caso de dinero cerrado como «Devuelto» sí la detiene', async () => {
    const spei = { ...PEDIDO, paymentMethod: 'SPEI', stripePaymentIntentId: null }
    expect(await porQueNoSale(spei)).toBeNull()
    db.moneyAnomaly.findMany.mockResolvedValue([{ resolvedAt: hace(1), resolutionKind: 'DEVUELTO' }])
    expect(await porQueNoSale(spei)).toMatchObject({ devuelto: true })
    expect(db.moneyAnomaly.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { category: 'TERMINAL_PAID_NOT_SHIPPED', stripeEventId: { startsWith: 'terminal-sin-enviar:ord_1:' } },
      }),
    )
    expect(intento).not.toHaveBeenCalled()
  })

  it('tarjeta: quien cerró su caso como «Devuelto» (p. ej. por transferencia) termina el pedido, diga lo que diga Stripe', async () => {
    db.moneyAnomaly.findMany.mockResolvedValue([{ resolvedAt: hace(1), resolutionKind: 'DEVUELTO' }])
    expect(await porQueNoSale(PEDIDO)).toMatchObject({ devuelto: true })
    expect(db.terminalOrder.updateMany).toHaveBeenCalledTimes(1)
  })
})

describe('revisarPagadosSinEnviar (cada 6 horas)', () => {
  it('registra lo que ya se devolvió en Stripe sin abrir caso', async () => {
    intento.mockResolvedValue(cobrado({ refunded: true }))
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(40) }])
    expect(db.terminalOrder.updateMany).toHaveBeenCalledTimes(1)
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('a los 14 días pagada y sin salir abre UN caso de dinero con su importe; antes no', async () => {
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'REJECTED', status: 'ACTIVE' })
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(13) }])
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(15) }])
    const { data, skipDuplicates } = db.moneyAnomaly.createMany.mock.calls[0][0]
    expect(skipDuplicates).toBe(true)
    expect(data).toEqual([
      expect.objectContaining({
        category: 'TERMINAL_PAID_NOT_SHIPPED',
        stripeEventId: 'terminal-sin-enviar:ord_1:0',
        venueId: 'v1',
        amount: '4640.00',
      }),
    ])
  })

  it('un SPEI aprobado tarde cuenta desde que se aprobó, no desde que se pidió (hz:7ec64f51:D13)', async () => {
    const pedido = { ...PEDIDO, paymentMethod: 'SPEI' as const, stripePaymentIntentId: null, createdAt: hace(40) }
    await revisarPagadosSinEnviar([{ ...pedido, speiApprovedAt: hace(1) }])
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    await revisarPagadosSinEnviar([{ ...pedido, speiApprovedAt: hace(15) }])
    expect(db.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(db.moneyAnomaly.createMany.mock.calls[0][0].data)).toContain('(15 días desde que se pagó)')
  })

  it('con un caso abierto no nace otro; cerrado como «Explicado», vuelve a los 14 días si sigue sin salir', async () => {
    const viejo = { ...PEDIDO, createdAt: hace(40) }
    db.moneyAnomaly.findMany.mockResolvedValue([{ resolvedAt: null, resolutionKind: null }])
    await revisarPagadosSinEnviar([viejo])
    db.moneyAnomaly.findMany.mockResolvedValue([{ resolvedAt: hace(13), resolutionKind: 'EXPLICADO' }])
    await revisarPagadosSinEnviar([viejo])
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    db.moneyAnomaly.findMany.mockResolvedValue([{ resolvedAt: hace(15), resolutionKind: 'EXPLICADO' }])
    await revisarPagadosSinEnviar([viejo])
    expect(db.moneyAnomaly.createMany.mock.calls[0][0].data[0].stripeEventId).toBe('terminal-sin-enviar:ord_1:1')
  })

  it('si Stripe nunca contesta por un pedido viejo, el caso se abre igual', async () => {
    intento.mockRejectedValue(new Error('timeout'))
    await revisarPagadosSinEnviar([PEDIDO])
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(15) }])
    expect(db.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
  })

  it('el caso abierto dice el motivo de hoy: llega una disputa y deja de decir «envíala»', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true }))
    disputas.mockResolvedValue({ data: [{ status: 'needs_response' }] })
    db.moneyAnomaly.findMany.mockResolvedValue([{ id: 'caso', resolvedAt: null, observedState: { texto: 'Ya puede salir' } }])
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(20) }])
    expect(db.moneyAnomaly.updateMany).toHaveBeenCalledWith({
      where: { id: 'caso', resolvedAt: null },
      data: { observedState: { texto: expect.stringMatching(/reclamó este cobro.*No devuelvas el dinero por otro lado/), disputa: 'Sí' } },
    })
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('si Stripe no contesta, el caso abierto se queda como estaba: no borra que hay una disputa', async () => {
    intento.mockRejectedValue(new Error('timeout'))
    db.moneyAnomaly.findMany.mockResolvedValue([{ id: 'caso', resolvedAt: null, observedState: { texto: 'x', disputa: 'Sí' } }])
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(20) }])
    expect(db.moneyAnomaly.updateMany).not.toHaveBeenCalled()
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('una disputa ganada antes de los 14 días: el caso abierto deja de decir «no la envíes»', async () => {
    db.moneyAnomaly.findMany.mockResolvedValue([{ id: 'caso', resolvedAt: null, observedState: { texto: 'x', disputa: 'Sí' } }])
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(3) }])
    expect(db.moneyAnomaly.updateMany.mock.calls[0][0].data.observedState).toEqual({ texto: expect.stringMatching(/Ya puede salir/) })
  })

  it('una disputa que el caso cerrado no conocía abre otro ese día; la que ya se explicó espera sus 14 días', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true }))
    disputas.mockResolvedValue({ data: [{ status: 'needs_response' }] })
    const cerrado = { resolvedAt: hace(2), resolutionKind: 'EXPLICADO' }
    db.moneyAnomaly.findMany.mockResolvedValue([{ ...cerrado, observedState: { texto: 'x', disputa: 'Sí' } }])
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(20) }])
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    db.moneyAnomaly.findMany.mockResolvedValue([{ ...cerrado, observedState: { texto: 'x' } }])
    await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(20) }])
    expect(db.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
  })

  it('el caso dice qué falta de verdad: los documentos, o sólo enviarla', async () => {
    const texto = async () => {
      db.moneyAnomaly.createMany.mockClear()
      await revisarPagadosSinEnviar([{ ...PEDIDO, createdAt: hace(15) }])
      return db.moneyAnomaly.createMany.mock.calls[0][0].data[0].observedState.texto
    }
    expect(await texto()).toMatch(/Ya puede salir: envíala y márcala como enviada/)
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'REJECTED', status: 'ACTIVE' })
    expect(await texto()).toMatch(/no tiene aprobados sus documentos.*Pídele los que falten/)
    db.venue.findUnique.mockResolvedValue({ kycStatus: 'VERIFIED', status: 'SUSPENDED' })
    expect(await texto()).toMatch(/No la envíes todavía: este negocio está suspendido o cerrado/)
  })

  it('una disputa abre el caso el mismo día', async () => {
    intento.mockResolvedValue(cobrado({ disputed: true }))
    disputas.mockResolvedValue({ data: [{ status: 'needs_response' }] })
    await revisarPagadosSinEnviar([PEDIDO])
    expect(db.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
  })

  it('si Stripe no contesta por uno, los demás se revisan', async () => {
    intento.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(cobrado({ refunded: true }))
    await revisarPagadosSinEnviar([PEDIDO, { ...PEDIDO, id: 'ord_2' }])
    expect(db.terminalOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'ord_2' }) }))
  })
})
