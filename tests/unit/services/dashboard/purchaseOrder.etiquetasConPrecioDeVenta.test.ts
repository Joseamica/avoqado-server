/**
 * hz:20bf198f:D11 · La etiqueta que se imprime desde una orden de compra se pega en la mercancía: lleva el precio al público, nunca lo que se le pagó
 * al proveedor. Un insumo no se vende: sale sin precio.
 */
jest.mock('@/services/labels/labelPdfRenderer', () => ({
  ...jest.requireActual('@/services/labels/labelPdfRenderer'),
  renderLabelsPdf: jest.fn(async () => ({ pdfBuffer: Buffer.from(''), totalLabels: 1 })),
}))
import { Prisma } from '@prisma/client'
import { renderLabelsPdf } from '@/services/labels/labelPdfRenderer'
import { generateLabels } from '@/services/dashboard/purchaseOrder.service'
import { generateProductLabels } from '@/services/dashboard/productLabel.service'
import { prismaMock } from '@tests/__helpers__/setup'

const d = (n: string) => new Prisma.Decimal(n)
const base = { sku: 'S', gtin: null, unit: 'UNIT' }
const renglon = (id: string, mas: object) => ({
  id,
  quantityOrdered: d('2'),
  unitPrice: d('240'),
  rawMaterial: null,
  product: null,
  ...mas,
})

it('🔴 mercancía con su precio de venta; insumo y producto sin precio, vacío', async () => {
  const items = [
    renglon('caja', { product: { id: 'p1', name: 'Refresco', price: d('25.5'), ...base, unit: 'KILOGRAM', soldByWeight: false } }), // la caja costó $240
    renglon('gratis', { product: { id: 'p2', name: 'Muestra', price: null, ...base } }),
    renglon('insumo', { rawMaterial: { id: 'r1', name: 'Harina', ...base } }),
  ]
  prismaMock.purchaseOrder.findUnique.mockResolvedValue({ id: 'po', items })
  await generateLabels('v1', 'po', { items: items.map(i => ({ itemId: i.id, quantity: 1 })), details: { price: true } } as never)
  const impresas = jest.mocked(renderLabelsPdf).mock.calls[0][0]
  expect(impresas.map(e => [e.name, e.price, e.unit])).toEqual([
    ['Refresco', '25.5', 'PIECE'],
    ['Muestra', null, 'UNIT'],
    ['Harina', null, 'UNIT'],
  ])
})

it('🔴 desde la orden y desde Artículos, la etiqueta sabe qué talla y color es, en el orden de sus opciones (D14)', async () => {
  const valor = (position: number, value: string) => ({ option: { name: 'x', position }, optionValue: { value, position: 0 } })
  const playera = { id: 'p1', name: 'Playera · M · Azul', price: d('159'), soldByWeight: false, ...base }
  const conTalla = { ...playera, variantValues: [valor(1, 'Azul'), valor(0, 'M')] }
  const sinTalla = { ...playera, id: 'p2', name: 'Gorra', variantValues: [] }
  const items = [
    renglon('a', { product: conTalla }),
    renglon('b', { product: sinTalla }),
    renglon('c', { rawMaterial: { id: 'r1', name: 'Tela', ...base } }),
  ]
  const imprimir = jest.mocked(renderLabelsPdf)

  imprimir.mockClear()
  prismaMock.purchaseOrder.findUnique.mockResolvedValue({ id: 'po', items })
  await generateLabels('v1', 'po', { items: items.map(i => ({ itemId: i.id, quantity: 1 })), details: {} } as never)
  prismaMock.product.findMany.mockResolvedValue([conTalla, sinTalla])
  await generateProductLabels('v1', { items: ['p1', 'p2'].map(productId => ({ productId, quantity: 1 })), details: {} } as never)

  expect(imprimir.mock.calls.map(([e]) => e.map(x => x.variantName))).toEqual([
    ['M · Azul', null, null],
    ['M · Azul', null],
  ])
  // Lo que hace falta para saberlo se le pide a la base en los dos.
  expect(prismaMock.purchaseOrder.findUnique.mock.lastCall![0].include.items.include.product.include.variantValues).toBeDefined()
  expect(prismaMock.product.findMany.mock.lastCall![0].select.variantValues).toBeDefined()
})
