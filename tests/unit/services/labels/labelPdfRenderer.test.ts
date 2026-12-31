import PDFDocument from 'pdfkit'
import {
  getUnitAbbreviation,
  imprimible,
  unidadDelPrecio,
  renderLabelsPdf,
  type LabelConfig,
} from '../../../../src/services/labels/labelPdfRenderer'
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

// Lo que de verdad se dibuja, renglón por renglón, ya con los cortes de pdfkit.
const loDibujado = () =>
  jest.spyOn(PDFDocument.prototype as any, '_fragment') as unknown as jest.SpyInstance<void, [string, number, number]>

// Codex r4–r6: en una etiqueta angosta el «…» se comía la talla y dos tallas salían iguales. Baja de renglón en vez de cortarse.
it.each(FORMATOS)('🔴 %s: un nombre largo baja de renglón y la talla, el SKU y el precio se leen enteros', async labelType => {
  const dibujado = loDibujado()
  const { height } = { ...AVERY_TEMPLATES, ...DYMO_TEMPLATES, ...ZEBRA_TEMPLATES }[labelType]
  for (const itemName of [true, false])
    for (const variantName of ['Azul marino oscuro · M', 'Talla M · Azul marino · Manga larga', 'W32 L30 · Azul marino · Slim Fit']) {
      dibujado.mockClear()
      const details = { sku: true, gtin: false, variantName: true, price: true, unitAbbr: false, itemName }
      const item = { name: `Playera deportiva · ${variantName}`, variantName, sku: 'PANTALON_32_AZUL', price: '159', labelQuantity: 1 }
      const { pdfBuffer } = await renderLabelsPdf([item], { labelType, barcodeFormat: 'NONE', details })
      const dice = dibujado.mock.calls.map(c => c[0].trim()).join(' ')
      expect(dice).toBe(itemName ? `${item.name} SKU: ${item.sku} $159` : `SKU: ${item.sku} ${variantName} $159`)
      expect(countPages(pdfBuffer)).toBe(1)
      const ys = dibujado.mock.calls.map(c => c[2])
      expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(height)
    }
  dibujado.mockRestore()
})

it.each([
  [
    'CHAMARRA IMPERMEABLE PARA CABALLERO CON CAPUCHA DESMONTABLE\nAZUL MARINO · M',
    'CHAMARRA IMPERMEABLE PARA CABALLERO CON CAPUCHA DESMONTABLE AZUL MARINO · M',
  ],
  ['Playera deportiva de mujer · Azul marino 💙 · M', 'Playera deportiva de mujer · Azul marino  · M'],
  ['Cafe\u0301 de olla', 'Café de olla'],
  ['Plata 925‰ · Cœur Š † «ñ» ½ €', 'Plata 925‰ · Cœur Š † «ñ» ½ €'], // lo que sí se imprime se queda
  ['A  01', 'A  01'],
  ['Tubo 1\u20091/2” ™ ©', 'Tubo 1\u20091/2” ™ ©'],
  ['Café ☕️ · M', 'Café  · M'],
])('🔴 un salto de línea o un emoji no enciman el precio ni sacan la talla del papel (Codex r7 y r8): %j', async (name, esperado) => {
  const dibujado = loDibujado()
  const details = { sku: false, gtin: false, variantName: false, price: true, unitAbbr: false, itemName: true }
  const imprime = (barcodeFormat: 'SKU' | 'NONE') =>
    renderLabelsPdf([{ name, sku: 'A01', price: '159', labelQuantity: 1 }], { labelType: 'zebra-1x1', barcodeFormat, details })
  await imprime('NONE')
  expect(dibujado.mock.calls.map(c => c[0].trim()).join(' ')).toBe(`${esperado} $159`)
  dibujado.mockClear()
  await imprime('SKU') // con el código sobra menos alto: ahí se encimaban
  const ys = dibujado.mock.calls.map(c => c[2])
  for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThan(4)
  dibujado.mockRestore()
})

it('🔴 la limpieza no junta dos números ni deja un salto, con ningún signo (Codex r10)', () => {
  for (let c = 0; c <= 0xffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue
    const signo = String.fromCharCode(c)
    if (/\p{M}/u.test(signo)) continue // un acento suelto se une a su letra
    const dice = imprimible(`Tubo 1 ${signo}1/2`)
    if (!/^Tubo 1 .*1\/2$/.test(dice) || /[\r\n\v\f\u0085\u2028\u2029]/.test(dice))
      throw new Error(`U+${c.toString(16)}: ${JSON.stringify(dice)}`)
  }
})
