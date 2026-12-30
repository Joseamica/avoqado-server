import PDFDocument from 'pdfkit'
import { getUnitAbbreviation, unidadDelPrecio, renderLabelsPdf, type LabelConfig } from '../../../../src/services/labels/labelPdfRenderer'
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
it.each(FORMATOS)('🔴 %s: si algo no cabe, primero sale el que ya va en el código de barras (Codex r2 #5)', async labelType => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const agua = { name: 'Agua mineral', sku: 'AGUA-01', gtin: '7501055363278', price: '25', unit: 'PIECE', labelQuantity: 1 }
  for (const [barcodeFormat, otro, repetido] of [
    ['SKU', 'GTIN: 7501055363278', 'SKU: AGUA-01'],
    ['GTIN', 'SKU: AGUA-01', 'GTIN: 7501055363278'],
  ] as const) {
    for (const price of [true, false]) {
      texto.mockClear()
      const details = { sku: true, gtin: true, variantName: false, price, itemName: true, unitAbbr: true }
      await renderLabelsPdf([agua], { labelType, barcodeFormat, details })
      const dice = texto.mock.calls.map(c => c[0])
      if (dice.includes(repetido)) expect(dice).toContain(otro)
    }
  }
  texto.mockRestore()
})
it('🔴 la unidad del precio es la de la caja: por kilo sólo si se vende por peso (Codex r2 #4)', () => {
  expect(unidadDelPrecio({ unit: 'KILOGRAM', soldByWeight: true })).toBe('KILOGRAM')
  expect(unidadDelPrecio({ unit: 'UNIT', soldByWeight: true })).toBe('KILOGRAM')
  expect(unidadDelPrecio({ unit: 'KILOGRAM', soldByWeight: false })).toBe('PIECE')
  expect(unidadDelPrecio({ unit: 'BOX', soldByWeight: false })).toBe('BOX')
  expect(unidadDelPrecio({ unit: null, soldByWeight: false })).toBeNull()
})

// hz:20bf198f:D14: con sólo «variante» y «precio», «Playera · M · Azul» salía como «$159», sin decir cuál era.
it.each([
  [{ itemName: false }, 'Playera · M · Azul', ['M · Azul', '$159']],
  [{ itemName: true }, 'Playera · M · Azul', ['Playera · M · Azul', '$159']], // ya la trae: no se repite
  [{ itemName: true }, 'Playera azul', ['Playera azul', 'M · Azul', '$159']], // le cambiaron el nombre
])('🔴 la talla sale una sola vez: %j «%s»', async (marcado, name, esperado) => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const details = { sku: false, gtin: false, variantName: true, price: true, unitAbbr: false, ...marcado }
  await renderLabelsPdf([{ name, variantName: 'M · Azul', price: '159', labelQuantity: 1 }], {
    labelType: 'avery-5160',
    barcodeFormat: 'NONE',
    details,
  })
  expect(texto.mock.calls.map(c => c[0])).toEqual(esperado)
  texto.mockRestore()
})

// Codex r4 y r5: en una etiqueta chica se perdía la talla y dos tallas salían iguales, fuera al final, antes del color o justo en la orilla.
it.each(FORMATOS)('🔴 %s: con nombres largos la talla y el precio se siguen leyendo', async labelType => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const variantes = [
    'Azul marino jaspeado oscuro · M',
    'Talla M · Azul marino jaspeado oscuro',
    'W32 L30 · Azul marino',
    'Verde militar · 32',
  ]
  for (const itemName of [true, false])
    for (const variantName of variantes) {
      const details = { sku: false, gtin: false, variantName: true, price: true, unitAbbr: false, itemName }
      const playera = { name: `Playera deportiva de manga larga · ${variantName}`, variantName, price: '159', labelQuantity: 1 }
      texto.mockClear()
      await renderLabelsPdf([playera], { labelType, barcodeFormat: 'NONE', details })
      const [dice, , , opciones] = texto.mock.calls.find(c => c[3].lineBreak === false)!
      expect(texto.mock.lastCall![0]).toBe('$159')
      expect(dice.split(' · ')).toContain(variantName.split(' · ').find(v => /^(M|Talla M|W32 L30|32)$/.test(v)))
      expect(opciones).toEqual({ lineBreak: false }) // nadie lo vuelve a cortar
      const enDos = itemName && texto.mock.calls.length === 3
      const doc = texto.mock.contexts[0] as InstanceType<typeof PDFDocument>
      const ancho = { ...AVERY_TEMPLATES, ...DYMO_TEMPLATES, ...ZEBRA_TEMPLATES }[labelType].width - 10
      expect(
        doc
          .font(itemName && !enDos ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(5)
          .widthOfString(dice),
      ).toBeLessThanOrEqual(ancho)
    }
  texto.mockRestore()
})

it('lo que no es la talla se manda como siempre: el SKU largo no pierde su principio (Codex r5)', async () => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const details = { sku: true, gtin: false, variantName: false, price: true, unitAbbr: false, itemName: true }
  const vestido = { name: 'Vestido largo de noche con bordado', sku: 'VESTIDO_ROJO_TALLAXL', price: '159', labelQuantity: 1 }
  await renderLabelsPdf([vestido], { labelType: 'zebra-1x1', barcodeFormat: 'NONE', details })
  expect(texto.mock.calls.map(c => c[0])).toEqual([vestido.name, `SKU: ${vestido.sku}`, '$159'])
  expect(texto.mock.calls.every(c => (c[3] as { ellipsis?: boolean }).ellipsis)).toBe(true)
  texto.mockRestore()
})

it('en una 1×1 el nombre y la variante van en dos renglones: «claro» y «oscuro» no salen iguales', async () => {
  const texto = jest.spyOn(PDFDocument.prototype, 'text')
  const details = { sku: false, gtin: false, variantName: false, price: true, unitAbbr: false, itemName: true }
  const v = 'Azul marino oscuro · M'
  await renderLabelsPdf([{ name: `Playera deportiva · ${v}`, variantName: v, price: '159', labelQuantity: 1 }], {
    labelType: 'zebra-1x1',
    barcodeFormat: 'NONE',
    details,
  })
  expect(texto.mock.calls.map(c => c[0])).toEqual(['Playera deportiva', v, '$159'])
  texto.mockRestore()
})
