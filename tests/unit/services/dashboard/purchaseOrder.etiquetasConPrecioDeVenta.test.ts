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
