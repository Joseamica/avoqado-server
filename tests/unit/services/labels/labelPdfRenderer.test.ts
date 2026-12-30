import PDFDocument from 'pdfkit'
import { getUnitAbbreviation, renderLabelsPdf, type LabelConfig } from '../../../../src/services/labels/labelPdfRenderer'
import { AVERY_TEMPLATES, DYMO_TEMPLATES, ZEBRA_TEMPLATES } from '../../../../src/services/labels/labelTemplates'
import { UNIT_METADATA } from '../../../../src/utils/unitConversion'

const countPages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length

const cfg = (labelType: string): LabelConfig => ({
  labelType,
  barcodeFormat: 'SKU',
  details: { sku: true, gtin: false, variantName: false, price: true, itemName: true, unitAbbr: false },
})

const items = (n: number, labelQuantity = 1) =>
  Array.from({ length: n }, (_, i) => ({ name: `VESTIDO ${i}`, sku: `IQ-VESTIDO-${i}`, price: '100', labelQuantity }))

describe('renderLabelsPdf — paginación', () => {
  // Zebra/DYMO = 1 etiqueta por página. Con cantidad 1 por artículo, la etiqueta 2 en
  // adelante se dibujaba fuera de la hoja en vez de en una página nueva.
  it('una etiqueta por página en Zebra con cantidad 1 por artículo', async () => {
    const { pdfBuffer, totalLabels } = await renderLabelsPdf(items(3), cfg('zebra-1.2x0.85'))
    expect(totalLabels).toBe(3)
    expect(countPages(pdfBuffer)).toBe(3)
  })

  it('una etiqueta por página en Zebra con cantidad 2', async () => {
    const { pdfBuffer } = await renderLabelsPdf(items(2, 2), cfg('zebra-1.2x0.85'))
    expect(countPages(pdfBuffer)).toBe(4)
  })

  it('Avery 5160 (30 por hoja): 31 etiquetas = 2 hojas, sin hoja vacía al final', async () => {
    expect(countPages((await renderLabelsPdf(items(31), cfg('avery-5160'))).pdfBuffer)).toBe(2)
    expect(countPages((await renderLabelsPdf(items(30), cfg('avery-5160'))).pdfBuffer)).toBe(1)
  })
})

// D56 (#10): CASE y BOX salían los dos como «caja», pero CASE convierte a 24 piezas y BOX a una.
it('d56: la caja de 24 no se llama igual que la caja suelta', () => {
  expect(getUnitAbbreviation('CASE')).toBe(`caja de ${UNIT_METADATA.CASE.toBaseConversion}`)
  expect(getUnitAbbreviation('BOX')).toBe('caja')
})

// hz:20bf198f:D11: en 5 de los 13 formatos el precio marcado no salía (no cabía y se tiraba), y en otro salía sin su «kg».
const FORMATOS = Object.keys({ ...AVERY_TEMPLATES, ...DYMO_TEMPLATES, ...ZEBRA_TEMPLATES })
it.each(FORMATOS)('🔴 %s: siempre sale el nombre y el precio con su unidad, en una sola página', async labelType => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const details = { sku: true, gtin: true, variantName: false, price: true, itemName: true, unitAbbr: true }
  const queso = {
    name: 'Queso Oaxaca de rancho',
    sku: 'QUESO-OAX-01',
    gtin: '7501055363278',
    price: '159',
    unit: 'KILOGRAM',
    labelQuantity: 1,
  }
  for (const barcodeFormat of ['SKU', 'GTIN', 'NONE'] as const) {
    texto.mockClear()
    const { pdfBuffer } = await renderLabelsPdf([queso], { labelType, barcodeFormat, details })
    const dice = texto.mock.calls.map(c => c[0])
    expect(dice).toEqual(expect.arrayContaining(['Queso Oaxaca de rancho', '$159 / kg']))
    expect(countPages(pdfBuffer)).toBe(1)
  }
  texto.mockRestore()
})
it('la unidad sin precio sale sola, como antes', async () => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const details = { sku: false, gtin: false, variantName: false, price: true, itemName: true, unitAbbr: true }
  await renderLabelsPdf([{ name: 'Harina', unit: 'KILOGRAM', price: null, labelQuantity: 1 }], {
    labelType: 'avery-5160',
    barcodeFormat: 'NONE',
    details,
  })
  expect(texto.mock.calls.map(c => c[0])).toEqual(['Harina', 'kg'])
  texto.mockRestore()
})
