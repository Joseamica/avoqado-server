import type { Request, Response } from 'express'
import { CreatePurchaseOrderSchema, UpdatePurchaseOrderFeesSchema, UpdatePurchaseOrderSchema } from '@/schemas/dashboard/inventory.schema'
import { validateRequest } from '@/middlewares/validation'

const id = 'caaaaaaaaaaaaaaaaaaaaaaaa'
const item = { rawMaterialId: id, quantityOrdered: 1, unit: 'KILOGRAM', unitPrice: 1 }
const params = { venueId: id, purchaseOrderId: id }
const create = { supplierId: id, orderDate: '2026-12-07T12:00:00.000Z' }

describe('r6-5: los números de una compra deben caber en sus columnas', () => {
  it.each([CreatePurchaseOrderSchema, UpdatePurchaseOrderSchema])(
    'rechaza la cantidad que desborda al redondear y el precio demasiado alto',
    async schema => {
      for (const [values, message] of [
        [{ quantityOrdered: 1_000_000_000 }, /La cantidad.*1,000,000,000/],
        [{ quantityOrdered: 999_999_999.9995 }, /La cantidad.*1,000,000,000/],
        [{ unitPrice: 999_999.999999995 }, /menor a \$1,000,000/],
      ] as const) {
        const next = jest.fn()
        const request: Pick<Request, 'params' | 'body'> = { params, body: { ...create, items: [{ ...item, ...values }] } }
        await validateRequest(schema)(request as Request, {} as Response, next)
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(message) }))
      }
      expect(
        schema.safeParse({
          params,
          body: { ...create, items: [{ ...item, quantityOrdered: 999_999_999.999, unitPrice: 999_999.99999999 }] },
        }).success,
      ).toBe(true)
    },
  )

  it.each([CreatePurchaseOrderSchema, UpdatePurchaseOrderFeesSchema])(
    'rechaza tasas fuera del porcentaje admitido en español',
    async schema => {
      for (const field of ['taxRate', 'commissionRate']) {
        const next = jest.fn()
        const request: Pick<Request, 'params' | 'body'> = { params, body: { ...create, items: [item], [field]: 10 } }
        await validateRequest(schema)(request as Request, {} as Response, next)
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/entre 0 y 100 %/) }))
      }
      expect(schema.safeParse({ params, body: { ...create, items: [item], taxRate: 0.160049, commissionRate: 1 } }).success).toBe(true)
    },
  )
})
