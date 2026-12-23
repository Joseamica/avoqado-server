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

// hz:b269897f:D8 · Tarea 4: `ivaCompra` por renglón, todos o ninguno.
describe('D8: IVA de compra por renglón en el alta y la edición', () => {
  const MENSAJE = 'Todos los renglones deben traer su IVA de compra, o ninguno.'
  const otro = 'cbbbbbbbbbbbbbbbbbbbbbbbb'
  const conIva = (ivaCompra: unknown, rawMaterialId = id) => ({ ...item, rawMaterialId, ivaCompra })
  const issues = (result: { success: boolean; error?: { issues: Array<{ message: string; path: Array<string | number> }> } }) =>
    result.error?.issues ?? []

  it.each([
    ['alta', (items: unknown[]) => CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, items } })],
    ['edición', (items: unknown[]) => UpdatePurchaseOrderSchema.safeParse({ params, body: { items } })],
  ] as const)('%s: todos con ivaCompra es válida y lo conserva', (_nombre, parse) => {
    const result = parse([conIva('IVA_16'), conIva('IVA_0', otro), conIva('EXENTO', 'cccccccccccccccccccccccc2')])
    expect(result.success).toBe(true)
    const items = (result as any).data.body.items
    expect(items.map((i: any) => i.ivaCompra)).toEqual(['IVA_16', 'IVA_0', 'EXENTO'])
  })

  it.each([
    ['alta', (items: unknown[]) => CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, items } })],
    ['edición', (items: unknown[]) => UpdatePurchaseOrderSchema.safeParse({ params, body: { items } })],
  ] as const)('%s: unos con ivaCompra y otros sin él es 400 con el mensaje, en `items`', (_nombre, parse) => {
    for (const mezcla of [
      [conIva('IVA_16'), { ...item, rawMaterialId: otro }],
      [{ ...item }, conIva('IVA_0', otro)],
    ]) {
      const result = parse(mezcla)
      expect(result.success).toBe(false)
      expect(issues(result as any)).toContainEqual(expect.objectContaining({ message: MENSAJE, path: expect.arrayContaining(['items']) }))
    }
  })

  it.each([
    ['alta', (items: unknown[]) => CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, items } })],
    ['edición', (items: unknown[]) => UpdatePurchaseOrderSchema.safeParse({ params, body: { items } })],
  ] as const)('%s: null, 8, "IVA_8" y otros valores fuera de los tres se rechazan', (_nombre, parse) => {
    for (const malo of [null, 8, 'IVA_8', 0.16, 'iva_16', '']) {
      expect(parse([conIva(malo)]).success).toBe(false)
    }
  })

  // S5: el middleware enseña el mensaje de zod tal cual: en español, nunca el «Invalid enum value» de fábrica.
  it.each([
    ['alta', (items: unknown[]) => CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, items } })],
    ['edición', (items: unknown[]) => UpdatePurchaseOrderSchema.safeParse({ params, body: { items } })],
  ] as const)('%s: un renglón con ivaCompra "IVA_8" dice el mensaje en español, en su renglón', (_nombre, parse) => {
    const result = parse([conIva('IVA_8')])
    expect(issues(result as any)).toContainEqual(
      expect.objectContaining({
        message: 'El IVA de compra debe ser 16 %, Tasa 0 % o Exento.',
        path: expect.arrayContaining(['items', 0, 'ivaCompra']),
      }),
    )
    expect(issues(result as any).some(i => /Invalid enum value|Expected/.test(i.message))).toBe(false)
  })

  it('el desborde del alta por renglón usa la cuenta por renglón y no el taxRate de cabecera', () => {
    const grande = (ivaCompra?: string) => ({ ...item, quantityOrdered: 62_500, unitPrice: 10_000, ...(ivaCompra ? { ivaCompra } : {}) })
    // Por renglón: 625 millones al 16 % = impuesto de 100 millones, no cabe (aunque el taxRate de cabecera diga 0).
    const alto = CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, taxRate: 0, items: [grande('IVA_16')] } })
    expect(alto.success).toBe(false)
    expect(issues(alto as any)).toContainEqual(
      expect.objectContaining({ message: expect.stringMatching(/impuesto/), path: ['body', 'items'] }),
    )
    // Sin ivaCompra, la llamada de D51: con taxRate 0 cabe.
    expect(CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, taxRate: 0, items: [grande()] } }).success).toBe(true)
    // Por renglón al 0 %: el taxRate de cabecera (1 = 100 %) se ignora y no desborda.
    const cero = { ...item, quantityOrdered: 10_000, unitPrice: 10_000, ivaCompra: 'IVA_0' }
    expect(CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, taxRate: 1, items: [cero] } }).success).toBe(true)
    expect(
      CreatePurchaseOrderSchema.safeParse({ params, body: { ...create, taxRate: 1, items: [{ ...cero, ivaCompra: undefined }] } }).success,
    ).toBe(false)
  })

  // Lo que devolvía el esquema de D51 (antes de D8) para el JSON que manda una pestaña anterior, sin `ivaCompra`.
  // Se capturó corriendo el esquema D51 con estos mismos cuerpos y pegando el resultado de `safeParse().data` tal cual.
  it('un alta de la pestaña anterior (sin ivaCompra ni taxRate) parsea EXACTAMENTE como con D51', () => {
    const result = CreatePurchaseOrderSchema.parse({
      params: { venueId: id },
      body: {
        supplierId: 'cbbbbbbbbbbbbbbbbbbbbbbbb',
        orderDate: '2026-12-07T12:00:00.000Z',
        expectedDeliveryDate: '2026-12-10T12:00:00.000Z',
        notes: 'Entrega por la mañana',
        commissionRate: 0.02,
        items: [
          { rawMaterialId: id, quantityOrdered: 12.5, unit: 'KILOGRAM', unitPrice: 48.75 },
          { productId: 'cccccccccccccccccccccccc2', quantityOrdered: 6, unit: 'UNIT', unitPrice: 19.9 },
          { rawMaterialId: 'cdddddddddddddddddddddddd', quantityOrdered: 3, unit: 'LITER', unitPrice: 360, presentationName: 'caja' },
        ],
      },
    })
    expect(result).toEqual({
      body: {
        supplierId: 'cbbbbbbbbbbbbbbbbbbbbbbbb',
        orderDate: '2026-12-07T12:00:00.000Z',
        expectedDeliveryDate: '2026-12-10T12:00:00.000Z',
        taxRate: 0.16,
        commissionRate: 0.02,
        notes: 'Entrega por la mañana',
        shippingAddressType: 'VENUE',
        items: [
          { rawMaterialId: id, quantityOrdered: 12.5, unit: 'KILOGRAM', unitPrice: 48.75 },
          { productId: 'cccccccccccccccccccccccc2', quantityOrdered: 6, unit: 'UNIT', unitPrice: 19.9 },
          { rawMaterialId: 'cdddddddddddddddddddddddd', quantityOrdered: 3, unit: 'LITER', unitPrice: 360, presentationName: 'caja' },
        ],
      },
    })
    expect(result.body.taxRate).toBe(0.16)
    expect(result.body.items.every((i: Record<string, unknown>) => !('ivaCompra' in i))).toBe(true)
  })

  it('una edición de la pestaña anterior (sin ivaCompra) parsea EXACTAMENTE como con D51', () => {
    const result = UpdatePurchaseOrderSchema.parse({
      params: { venueId: id, purchaseOrderId: 'ceeeeeeeeeeeeeeeeeeeeeeee' },
      body: {
        notes: 'Cambio de fecha',
        expectedDeliveryDate: '2026-12-11T12:00:00.000Z',
        version: '2026-12-07T15:30:00.000Z',
        items: [
          { id: 'cfffffffffffffffffffffffff', rawMaterialId: id, quantityOrdered: 12.5, unit: 'KILOGRAM', unitPrice: 48.75 },
          { id: null, productId: 'cccccccccccccccccccccccc2', quantityOrdered: 6, unit: 'UNIT', unitPrice: 19.9 },
          { rawMaterialId: 'cdddddddddddddddddddddddd', quantityOrdered: 3, unit: 'LITER', unitPrice: 360, presentationName: 'caja' },
        ],
      },
    })
    expect(result).toEqual({
      params: { venueId: id, purchaseOrderId: 'ceeeeeeeeeeeeeeeeeeeeeeee' },
      body: {
        expectedDeliveryDate: '2026-12-11T12:00:00.000Z',
        notes: 'Cambio de fecha',
        items: [
          { rawMaterialId: id, quantityOrdered: 12.5, unit: 'KILOGRAM', unitPrice: 48.75, id: 'cfffffffffffffffffffffffff' },
          { productId: 'cccccccccccccccccccccccc2', quantityOrdered: 6, unit: 'UNIT', unitPrice: 19.9, id: null },
          { rawMaterialId: 'cdddddddddddddddddddddddd', quantityOrdered: 3, unit: 'LITER', unitPrice: 360, presentationName: 'caja' },
        ],
        version: '2026-12-07T15:30:00.000Z',
      },
    })
    expect(result.body.items!.every((i: Record<string, unknown>) => !('ivaCompra' in i))).toBe(true)
  })
})
