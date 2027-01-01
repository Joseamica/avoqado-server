// tests/unit/services/fiscal/assembleSaleInput.test.ts
import { Prisma } from '@prisma/client'
import { buildCreateInvoiceParams } from '../../../../src/services/fiscal/cfdiPayloadBuilder'
import { assembleSaleInput, LoadedOrderForCfdi } from '../../../../src/services/fiscal/assembleSaleInput'

const D = (n: number) => new Prisma.Decimal(n)

const order: LoadedOrderForCfdi = {
  venueType: 'RESTAURANT',
  tipAmount: D(15),
  items: [
    {
      productName: 'Tacos',
      quantity: 2,
      unitPrice: D(50), // NET pesos
      discountAmount: D(0),
      product: {
        satProductKey: null,
        satUnitKey: null,
        objetoImp: '02',
        taxRate: D(0.16),
        category: { defaultSatProductKey: '90101500', defaultSatUnitKey: 'E48' },
      },
    },
  ],
}

describe('assembleSaleInput', () => {
  it('converts Decimal pesos → integer cents and carries SAT keys + tip', () => {
    const input = assembleSaleInput(order, {
      receptor: { rfc: 'XAXX010101000', razonSocial: 'PUBLICO EN GENERAL', regimenFiscal: '616', codigoPostal: '83240', usoCfdi: 'S01' },
      paymentMethod: 'CASH',
      metodoPago: 'PUE',
      idempotencyKey: 'cfdi-order-1',
    })
    expect(input.venueType).toBe('RESTAURANT')
    expect(input.tipCents).toBe(1500)
    expect(input.items[0].unitPriceCents).toBe(5000)
    expect(input.items[0].taxRate).toBe(0.16)
    expect(input.items[0].taxExempt).toBe(false)
    expect(input.items[0].categoryDefaultProductKey).toBe('90101500')
    expect(input.items[0].description).toBe('Tacos')
    expect(input.items[0].taxIncluded).toBe(false) // default order (no pricesIncludeIva) → NET
  })

  it('propagates pricesIncludeIva → every item is taxIncluded (gross/IVA-included sale, e.g. TPV)', () => {
    const grossOrder: LoadedOrderForCfdi = { ...order, pricesIncludeIva: true }
    const input = assembleSaleInput(grossOrder, {
      receptor: { rfc: 'XAXX010101000', razonSocial: 'P', regimenFiscal: '616', codigoPostal: '83240', usoCfdi: 'S01' },
      paymentMethod: 'CASH',
      metodoPago: 'PUE',
      idempotencyKey: 'k',
    })
    expect(input.items.every(it => it.taxIncluded === true)).toBe(true)
  })

  it('marks 0%/exempt items and tolerates a deleted product (null → sector default later)', () => {
    const exempt: LoadedOrderForCfdi = {
      ...order,
      items: [
        {
          productName: 'Libro',
          quantity: 1,
          unitPrice: D(100),
          discountAmount: D(0),
          product: { satProductKey: null, satUnitKey: null, objetoImp: '01', taxRate: D(0), category: null },
        },
      ],
    }
    const input = assembleSaleInput(exempt, {
      receptor: (order as any) && { rfc: 'XAXX010101000', razonSocial: 'P', regimenFiscal: '616', codigoPostal: '83240', usoCfdi: 'S01' },
      paymentMethod: 'CASH',
      metodoPago: 'PUE',
      idempotencyKey: 'k',
    })
    expect(input.items[0].taxExempt).toBe(true)
    expect(input.items[0].taxRate).toBe(0)
    expect(input.items[0].categoryDefaultProductKey).toBeNull()
  })

  it('handles a fully null product (deleted) without throwing', () => {
    const noProduct: LoadedOrderForCfdi = {
      ...order,
      items: [{ productName: 'X', quantity: 1, unitPrice: D(10), discountAmount: D(0), product: null }],
    }
    const input = assembleSaleInput(noProduct, {
      receptor: { rfc: 'XAXX010101000', razonSocial: 'P', regimenFiscal: '616', codigoPostal: '83240', usoCfdi: 'S01' },
      paymentMethod: 'CASH',
      metodoPago: 'PUE',
      idempotencyKey: 'k',
    })
    expect(input.items[0].taxRate).toBe(0.16) // default IVA when no product
    expect(input.items[0].satProductKey).toBeNull()
  })

  it('D9: un precio con más de 2 decimales viaja también como `unitPriceDecimal`; uno en centavos, no', () => {
    const opts = {
      receptor: { rfc: 'EKU9003173C9', razonSocial: 'X', regimenFiscal: '601', codigoPostal: '42501', usoCfdi: 'G03' },
      paymentMethod: 'CASH' as const,
      metodoPago: 'PUE' as const,
      idempotencyKey: 'k',
    }
    const conFraccion = assembleSaleInput(
      { ...order, items: [{ ...order.items[0], quantity: 1.537, unitPrice: new Prisma.Decimal('44.996747') }] },
      opts,
    )
    expect(conFraccion.items[0]).toMatchObject({ unitPriceCents: 4500, unitPriceDecimal: '44.996747' })
    expect(assembleSaleInput(order, opts).items[0]).not.toHaveProperty('unitPriceDecimal')
  })

  it('hz:28d26371:D4: un descuento con fracción de centavo viaja también como `discountDecimal`; uno en centavos, no', () => {
    const opts = {
      receptor: { rfc: 'EKU9003173C9', razonSocial: 'X', regimenFiscal: '601', codigoPostal: '42501', usoCfdi: 'G03' },
      paymentMethod: 'CASH' as const,
      metodoPago: 'PUE' as const,
      idempotencyKey: 'k',
    }
    const con = (descuento: string) =>
      assembleSaleInput({ ...order, items: [{ ...order.items[0], discountAmount: new Prisma.Decimal(descuento) }] }, opts)
    expect(con('12.756213').items[0]).toMatchObject({ discountCents: 1276, discountDecimal: '12.756213' })
    expect(buildCreateInvoiceParams(con('12.756213')).items[0]).toMatchObject({ discountCents: 1276, discountDecimal: '12.756213' })
    expect(con('12.75').items[0]).not.toHaveProperty('discountDecimal')
    expect(buildCreateInvoiceParams(con('12.75')).items[0]).not.toHaveProperty('discountDecimal')
  })

  it('hz:433063d4:D18: el renglón de un paquete toma clave y unidad SAT de su foto; sin factura en la foto, o con producto, todo como hoy', () => {
    const opts = {
      receptor: { rfc: 'EKU9003173C9', razonSocial: 'X', regimenFiscal: '601', codigoPostal: '42501', usoCfdi: 'G03' },
      paymentMethod: 'CASH' as const,
      metodoPago: 'PUE' as const,
      idempotencyKey: 'k',
    }
    const foto = (factura: object) => ({
      v: 1,
      creditPackId: 'p',
      name: '10 clases',
      items: [{ productId: 'c', quantity: 10, ...factura }],
    })
    const conFactura = foto({ satProductKey: '91101504', satUnitKey: 'E48' })
    const paquete = { ...order.items[0], productName: '10 clases', product: null }
    const claves = (item: LoadedOrderForCfdi['items'][number]) => {
      const { satProductKey, satUnitKey } = assembleSaleInput({ ...order, items: [item] }, opts).items[0]
      return [satProductKey, satUnitKey]
    }
    expect(claves({ ...paquete, creditPackSnapshot: conFactura })).toEqual(['91101504', 'E48'])
    // La foto de la caja del POS no trae la factura; una a medias tampoco sirve: la clave del giro, como siempre.
    for (const creditPackSnapshot of [null, foto({}), foto({ satProductKey: '91101504', satUnitKey: null }), {}])
      expect(claves({ ...paquete, creditPackSnapshot })).toEqual([null, null])
    expect(claves({ ...order.items[0], creditPackSnapshot: conFactura })).toEqual([null, null])
  })

  it('las claves del renglón (encargos) mandan sobre las del producto y las del paquete, siempre las dos juntas', () => {
    const opts = {
      receptor: { rfc: 'EKU9003173C9', razonSocial: 'X', regimenFiscal: '601', codigoPostal: '42501', usoCfdi: 'G03' },
      paymentMethod: 'CASH' as const,
      metodoPago: 'PUE' as const,
      idempotencyKey: 'k',
    }
    const producto = { ...order.items[0].product!, satProductKey: '90101800', satUnitKey: 'H87' }
    const creditPackSnapshot = { items: [{ satProductKey: '91101504', satUnitKey: 'E48' }] }
    const claves = (item: Partial<LoadedOrderForCfdi['items'][number]>) => {
      const { satProductKey, satUnitKey } = assembleSaleInput({ ...order, items: [{ ...order.items[0], ...item }] }, opts).items[0]
      return [satProductKey, satUnitKey]
    }
    const suyas = { satProductKey: '54101600', satUnitKey: 'GRM' }
    for (const resto of [{ product: producto }, { product: null, creditPackSnapshot }, { product: null }])
      expect(claves({ ...resto, ...suyas })).toEqual(['54101600', 'GRM'])
    // Con una sola no se completa con la de otro lado: se toman las dos de lo que sigue.
    for (const aMedias of [{}, { satProductKey: '54101600' }, { satUnitKey: 'GRM' }, { satProductKey: '54101600', satUnitKey: '' }]) {
      expect(claves({ ...aMedias, product: producto })).toEqual(['90101800', 'H87'])
      expect(claves({ ...aMedias, product: null, creditPackSnapshot })).toEqual(['91101504', 'E48'])
      expect(claves({ ...aMedias, product: null })).toEqual([null, null])
    }
  })
})

// hz:d3f83370:D1 — el PDF dice de qué ticket es: las últimas 6 del folio, la misma regla que la lista y el Excel de Facturas.
describe('el ticket en la factura', () => {
  const opciones = {
    receptor: { rfc: 'EKU9003173C9', razonSocial: 'ESCUELA KEMPER URGATE', regimenFiscal: '601', codigoPostal: '64000', usoCfdi: 'G03' },
    paymentMethod: 'CASH' as const,
    metodoPago: 'PUE' as const,
    idempotencyKey: 'k',
  }
  const ticket = (orderNumber?: string | null) => buildCreateInvoiceParams(assembleSaleInput({ ...order, orderNumber }, opciones)).ticket

  it('lleva las últimas 6 del folio; un folio corto va entero', () => {
    expect(ticket('ORD-1767000234567')).toBe('234567')
    expect(ticket('WAB2C')).toBe('WAB2C')
  })

  it('no parte un carácter a la mitad (la base rechazaría medio emoji y la venta no se podría facturar)', () => {
    expect(ticket('ORD-😀12345')).toBe('😀12345')
  })
  it('sin folio no manda nada', () => {
    expect(buildCreateInvoiceParams(assembleSaleInput(order, opciones))).not.toHaveProperty('ticket')
  })
})
