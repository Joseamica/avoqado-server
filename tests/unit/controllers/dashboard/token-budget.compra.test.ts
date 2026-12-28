/**
 * 🔴 Se cobra la tarjeta que la ventana enseñó (hz:99e19f75:D21): el panel ya mandaba `paymentMethodId` y el SERVIDOR lo ignoraba, así que con
 * dos tarjetas guardadas enseñaba una y cobraba la predeterminada.
 */
import type { NextFunction, Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'

const invoices = {
  create: jest.fn().mockResolvedValue({ id: 'in_1' }),
  finalizeInvoice: jest.fn().mockResolvedValue({}),
  pay: jest.fn().mockResolvedValue({ id: 'in_1', status: 'paid' }),
}
jest.mock('stripe', () => ({ __esModule: true, default: jest.fn(() => ({ invoices, invoiceItems: { create: jest.fn() } })) }))
jest.mock('@/services/dashboard/token-budget.service', () => ({
  __esModule: true,
  tokenBudgetService: { purchaseTokens: jest.fn().mockResolvedValue({ purchaseId: 'p1' }), completeInvoicePurchase: jest.fn() },
}))

import { purchase } from '@/controllers/dashboard/token-budget.dashboard.controller'
import { tokenBudgetService } from '@/services/dashboard/token-budget.service'

const compra = async (body: Record<string, unknown>) => {
  prismaMock.venue.findUnique.mockResolvedValue({
    stripeCustomerId: 'cus_sur',
    stripePaymentMethodId: 'pm_4444',
    currency: 'MXN',
    name: 'Sur',
  })
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const req = { authContext: { userId: 'duena', orgId: 'org-b', venueId: 'csucursalb', role: 'OWNER' }, body }
  await purchase(req as unknown as Request, res as unknown as Response, next as NextFunction)
  expect(next).not.toHaveBeenCalled()
}

it('🔴 cobra la tarjeta que la ventana enseñó, al cliente de Stripe de esa sucursal, y le abona a ella', async () => {
  await compra({ tokenAmount: 20000, paymentMethodId: 'pm_5556' })
  expect(invoices.create).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_sur', default_payment_method: 'pm_5556' }))
  expect(tokenBudgetService.purchaseTokens).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'csucursalb', tokenAmount: 20000 }))
})

it('regresión: sin tarjeta en la petición, la predeterminada', async () => {
  await compra({ tokenAmount: 20000 })
  expect(invoices.create).toHaveBeenLastCalledWith(expect.objectContaining({ default_payment_method: 'pm_4444' }))
})
