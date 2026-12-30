/**
 * A2 (cierre de tarjetas 1a): abrir la devolución en la terminal de una venta de tarjetas de regalo sin su cancelación iniciada
 * responde el rechazo de la regla única (`GiftCardError`, 409 con `code`). El controlador de la ruta del POS lo convertía en un
 * 500 «Error interno del servidor»: la app no sabía que tenía que iniciar «Cancelar venta».
 */
import type { Request, Response } from 'express'

import { requestRefundOnTerminal } from '@/controllers/mobile/terminal-payment.mobile.controller'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { GiftCardError } from '@/services/giftCards/giftCardErrors'
import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'

jest.mock('@/services/terminal-payment.service', () => ({ terminalPaymentService: { requestRefundOnTerminal: jest.fn() } }))
jest.mock('@/communication/sockets/terminal-registry', () => ({ terminalRegistry: { getTerminal: jest.fn() } }))

const abrir = terminalPaymentService.requestRefundOnTerminal as jest.Mock

function llamar(body: Record<string, unknown> = { paymentId: 'pay-1' }, headers: Record<string, string> = {}) {
  const res = { statusCode: 200, payload: undefined as unknown } as Response & { statusCode: number; payload: any }
  res.status = jest.fn((code: number) => {
    res.statusCode = code
    return res
  }) as never
  res.json = jest.fn((body: unknown) => {
    res.payload = body
    return res
  }) as never
  const req = {
    params: { venueId: 'v1', terminalId: 'AVQD-T1' },
    body,
    headers,
    authContext: { userId: 'staff-1' },
  } as unknown as Request
  return requestRefundOnTerminal(req, res).then(() => res)
}

describe('POST /terminals/:terminalId/refund-request — rechazos de tarjetas de regalo', () => {
  it('🔴 una venta de tarjetas sin la cancelación iniciada ⇒ 409 con su code y su texto (no un 500)', async () => {
    abrir.mockRejectedValue(
      new GiftCardError(
        'GIFT_CARD_CANCEL_NOT_STARTED',
        'Para devolver la venta de una tarjeta de regalo primero inicia su cancelación en Tarjetas de regalo › Cancelar venta.',
        409,
      ),
    )
    const res = await llamar()
    expect(res.statusCode).toBe(409)
    expect(res.payload).toEqual({
      success: false,
      code: 'GIFT_CARD_CANCEL_NOT_STARTED',
      message: 'Para devolver la venta de una tarjeta de regalo primero inicia su cancelación en Tarjetas de regalo › Cancelar venta.',
    })
  })

  it('regresión: el 400 de un cobro no elegible sigue igual (sin code)', async () => {
    abrir.mockRejectedValue(new BadRequestError('La terminal sólo puede devolver cobros con tarjeta hechos en la terminal.'))
    const res = await llamar()
    expect(res.statusCode).toBe(400)
    expect(res.payload).toEqual({ success: false, message: 'La terminal sólo puede devolver cobros con tarjeta hechos en la terminal.' })
  })
})

describe('POST /terminals/:terminalId/refund-request — «Sólo saldo a favor»', () => {
  it('pasa la excepción al servicio', async () => {
    abrir.mockResolvedValue({ requestId: 'r1', status: 'opened' })
    await llamar({ paymentId: 'pay-1', storeCreditOnlyException: 'DEFECTIVE' })
    expect(abrir).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'pay-1', storeCreditOnlyException: 'DEFECTIVE' }))
  })

  // D1: el POS publicado que no sabe del interruptor (ANDROID/WINDOWS ≤ 95, iOS ≤ 41, o sin cabeceras) lo marca la ruta del POS.
  it.each([
    [{ 'x-device-platform': 'ANDROID', 'x-app-version-code': '95' }, true],
    [{}, true],
    [{ 'x-device-platform': 'ANDROID', 'x-app-version-code': '96' }, false],
    [{ 'x-device-platform': 'IOS', 'x-app-version-code': '42' }, false],
  ])('D1: con las cabeceras %j le dice al servicio posSinSoloSaldo=%s', async (headers, vieja) => {
    abrir.mockResolvedValue({ requestId: 'r1', status: 'opened' })
    await llamar({ paymentId: 'pay-1' }, headers)
    expect(abrir).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'pay-1', posSinSoloSaldo: vieja }))
  })

  it('🔴 el rechazo STORE_CREDIT_ONLY llega con su 422, su code y su texto (no un 500)', async () => {
    const texto =
      'Este negocio devuelve sólo como saldo a favor. Usa Reembolso → Saldo a favor, o marca que es por defecto o cobro por error.'
    abrir.mockRejectedValue(new AppError(texto, 422, true, 'STORE_CREDIT_ONLY'))
    const res = await llamar()
    expect(res.statusCode).toBe(422)
    expect(res.payload).toEqual({ success: false, code: 'STORE_CREDIT_ONLY', message: texto })
  })
})

/** hz:15ec4b14:D7 — el importe que se eligió en la caja. */
describe('POST /terminals/:terminalId/refund-request — con importe', () => {
  it('pasa el importe y la propina al servicio, y contesta con cuánto abrió la terminal', async () => {
    abrir.mockResolvedValue({ requestId: 'r1', status: 'opened', maxRefundableCents: 12000, openedAmountCents: 5000 })
    const res = await llamar({ paymentId: 'pay-1', amountCents: 5000, tipRefundCents: 0 })
    expect(abrir).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5000, tipRefundCents: 0 }))
    expect(res.payload).toMatchObject({ success: true, openedAmountCents: 5000 })
  })

  it('un número que ya abrió otro importe ⇒ 409 con su texto (no un 500, que la caja lee como «quizá abrió»)', async () => {
    abrir.mockRejectedValue(new ConflictError('Ese número ya abrió el reembolso de otro cobro.', 'REFUND_REQUEST_ID_REUSED'))
    const res = await llamar()
    expect(res.statusCode).toBe(409)
    expect(res.payload).toMatchObject({ success: false, code: 'REFUND_REQUEST_ID_REUSED' })
  })

  it('🔴 una terminal que sólo reembolsa completo ⇒ 422 con su code y su texto (no un 500)', async () => {
    abrir.mockRejectedValue(new AppError('Esta terminal sólo reembolsa el cobro completo.', 422, true, 'TERMINAL_FULL_REFUND_ONLY'))
    const res = await llamar({ paymentId: 'pay-1', amountCents: 5000 })
    expect(res.statusCode).toBe(422)
    expect(res.payload).toEqual({
      success: false,
      code: 'TERMINAL_FULL_REFUND_ONLY',
      message: 'Esta terminal sólo reembolsa el cobro completo.',
    })
  })
})
