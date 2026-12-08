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
          body: { ...create, taxRate: 0, items: [{ ...item, quantityOrdered: 999_999_999.999 }] },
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

describe('r7-8: los importes calculados deben caber en sus columnas', () => {
  const line = (quantityOrdered: number, unitPrice: number, rawMaterialId = id) => ({ ...item, rawMaterialId, quantityOrdered, unitPrice })

  it.each([
    ['importe del renglón', [line(100_000, 100_000)], 0, 0],
    ['subtotal', [line(100_000, 50_000), line(100_000, 50_000, 'cbbbbbbbbbbbbbbbbbbbbbbbb')], 0, 0],
    ['impuesto', [line(10_000, 10_000)], 1, 0],
    ['comisión', [line(10_000, 10_000)], 0, 1],
    ['total', [line(99_500, 100_000)], 0.01, 0],
  ] as const)('responde 400 en español si desborda el %s', async (field, items, taxRate, commissionRate) => {
    const next = jest.fn()
    const request: Pick<Request, 'params' | 'body'> = { params, body: { ...create, items, taxRate, commissionRate } }
    await validateRequest(CreatePurchaseOrderSchema)(request as Request, {} as Response, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(field) }))
  })

  it('rechaza una edición con un renglón cuyo importe no cabe', () => {
    const result = UpdatePurchaseOrderSchema.safeParse({ params, body: { items: [line(100_000, 100_000)] } })
    expect(result.success).toBe(false)
  })

  it('acepta el impuesto de 99,999,999.99, el máximo de su columna', () => {
    const result = CreatePurchaseOrderSchema.safeParse({
      params,
      body: { ...create, items: [line(1000, 99_999.99999)], taxRate: 1, commissionRate: 0 },
    })
    expect(result.success).toBe(true)
  })
})
