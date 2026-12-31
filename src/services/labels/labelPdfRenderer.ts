/**
 * Shared Label PDF Renderer
 * Generic PDF label generation used by both purchase order labels and product labels.
 */

import PDFDocument from 'pdfkit'
import { getLabelTemplate, calculateLabelPosition } from './labelTemplates'
import { generateBarcode, getRecommendedBarcodeFormat } from './barcodeGenerator'
import logger from '@/config/logger'
import { Unit, UnitType } from '@prisma/client'
import { getUnitType } from '@/utils/unitConversion'
import { VARIANT_NAME_SEPARATOR } from '@/services/product-variants/variantNaming'

export interface LabelItem {
  name: string
  sku?: string | null
  gtin?: string | null
  price?: string | number | null
  unit?: string | null
  variantName?: string | null
  labelQuantity: number
}

export interface LabelConfig {
  labelType: string
  barcodeFormat: 'SKU' | 'GTIN' | 'NONE'
  details: {
    sku: boolean
    gtin: boolean
    variantName: boolean
    price: boolean
    itemName: boolean
    unitAbbr: boolean
  }
}

/**
 * Get unit abbreviation for labels
 */
export function getUnitAbbreviation(unit: Unit): string {
  const abbreviations: Record<Unit, string> = {
    // Weight units
    GRAM: 'g',
    KILOGRAM: 'kg',
    MILLIGRAM: 'mg',
    POUND: 'lb',
    OUNCE: 'oz',
    TON: 't',
    // Volume units - Liquid
    MILLILITER: 'ml',
    LITER: 'L',
    GALLON: 'gal',
    QUART: 'qt',
    PINT: 'pt',
    CUP: 'cup',
    FLUID_OUNCE: 'fl oz',
    TABLESPOON: 'tbsp',
    TEASPOON: 'tsp',
    // Count units
    UNIT: 'ud',
    PIECE: 'pz',
    DOZEN: 'dz',
    CASE: 'caja de 24', // 24 = UNIT_METADATA.CASE.toBaseConversion; «caja» a secas es BOX
    BOX: 'caja',
    BAG: 'bolsa',
    BOTTLE: 'bot',
    CAN: 'lata',
    JAR: 'frasco',
    // Length units
    METER: 'm',
    CENTIMETER: 'cm',
    MILLIMETER: 'mm',
    INCH: 'in',
    FOOT: 'ft',
    // Temperature units
    CELSIUS: '°C',
    FAHRENHEIT: '°F',
    // Time units
    MINUTE: 'min',
    HOUR: 'h',
    DAY: 'd',
  }
  return abbreviations[unit] || unit
}

/**
 * La unidad del PRECIO de un producto: la caja cobra por kilo sólo si «se vende por peso» y si no, por pieza. `unit` es la del inventario y se queda
 * en kilos al apagarlo: un paquete de $40 no puede decir «$40 / kg» (hz:20bf198f:D11).
 */
export function unidadDelPrecio({ unit, soldByWeight }: { unit: Unit | null; soldByWeight: boolean }): Unit | null {
  if (soldByWeight) return Unit.KILOGRAM
  return unit && getUnitType(unit) !== UnitType.COUNT ? Unit.PIECE : unit
}

/**
 * Un emoji sale «Ø=Ü™» y mide de más, y un salto de línea escrito en el nombre encimaba el precio (hz:20bf198f:D14). Sólo se quita eso, a
 * propósito: una lista de «lo permitido» borraba «‰» y los espacios finos de «1 1/2”».
 */
export const imprimible = (texto: string) =>
  texto
    .normalize('NFC')
    .replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' ') // todos los saltos que pdfkit obedece (UAX #14: BK, CR, LF, NL)
    .replace(/[\u{10000}-\u{10FFFF}\u2600-\u27BF\u2B00-\u2BFF]|\uFE0F|\u200D/gu, '')

type Renglon = { text: string; size: number; font: 'Helvetica' | 'Helvetica-Bold'; importa: number }

/** Lo que dice la etiqueta, en su orden. `importa`: qué se queda si no cabe todo; sale primero el que ya va en el código. */
function renglonesDe(item: LabelItem, { details, barcodeFormat }: LabelConfig): Renglon[] {
  const unidad = details.unitAbbr && item.unit ? getUnitAbbreviation(item.unit as Unit) : null
  const precio = details.price && item.price != null ? `$${item.price}` : null
  // «Playera · M» ya la trae al final: con el nombre marcado no se repite (hz:20bf198f:D14).
  const variante = details.variantName ? item.variantName : null
  const yaVaEnElNombre = details.itemName && item.name.endsWith(`${VARIANT_NAME_SEPARATOR}${variante}`)
  const renglones: Array<Renglon | false> = [
    details.itemName && { text: item.name, size: 8, font: 'Helvetica-Bold', importa: 6 },
    details.sku && !!item.sku && { text: `SKU: ${item.sku}`, size: 7, font: 'Helvetica', importa: barcodeFormat === 'SKU' ? 1 : 4 },
    details.gtin && !!item.gtin && { text: `GTIN: ${item.gtin}`, size: 7, font: 'Helvetica', importa: barcodeFormat === 'GTIN' ? 1 : 3 },
    !!variante && !yaVaEnElNombre && { text: variante, size: 7, font: 'Helvetica', importa: 5 },
    // Juntos: «$159» sin su «kg» dice otro precio.
    !!precio && { text: unidad ? `${precio} / ${unidad}` : precio, size: 9, font: 'Helvetica-Bold', importa: 7 },
    !precio && !!unidad && { text: unidad, size: 7, font: 'Helvetica', importa: 2 },
  ]
  return renglones.filter((r): r is Renglon => !!r).map(r => ({ ...r, text: imprimible(r.text) }))
}

/** hz:20bf198f:D11: en una etiqueta chica primero se encoge la letra (hasta 6 pt) y luego sale lo menos importante. Nunca el precio. */
export function renglonesQueCaben(renglones: Renglon[], alto: number): Renglon[] {
  const cabe = (rs: Renglon[]) => rs.reduce((suma, r) => suma + r.size, 0) * 1.15 <= alto
  for (let quedan = renglones; ; ) {
    let chicos = quedan
    while (!cabe(chicos) && chicos.some(r => r.size > 6)) chicos = chicos.map(r => ({ ...r, size: Math.max(6, r.size - 0.5) }))
    if (cabe(chicos) || quedan.length <= 1) return chicos
    const sobra = quedan.reduce((menos, r) => (r.importa < menos.importa ? r : menos))
    quedan = quedan.filter(r => r !== sobra)
  }
}

/**
 * Render labels to a PDF buffer.
 * Accepts a generic list of LabelItems and a LabelConfig.
 */
export async function renderLabelsPdf(items: LabelItem[], config: LabelConfig): Promise<{ pdfBuffer: Buffer; totalLabels: number }> {
  const labelTemplate = getLabelTemplate(config.labelType)

  const doc = new PDFDocument({
    size: labelTemplate.pageSize,
    margin: 0,
  })

  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))

  let labelIndex = 0
  let totalLabelsGenerated = 0

  for (const item of items) {
    for (let i = 0; i < item.labelQuantity; i++) {
      // Hoja llena → página nueva ANTES de dibujar (antes sólo saltaba dentro del mismo
      // artículo, y con cantidad 1 cada etiqueta siguiente caía fuera de la hoja).
      if (labelIndex === labelTemplate.labelsPerPage) {
        doc.addPage()
        labelIndex = 0
      }

      const position = calculateLabelPosition(labelIndex, labelTemplate)

      let yOffset = position.y + 5
      const labelBottom = position.y + labelTemplate.height

      // La letra se encoge (hasta 5 pt) antes de cortar: en una Zebra de 1.2" la talla es lo
      // que se perdía con el «…». Si ni así cabe, baja a otro renglón mientras sobre alto (hz:20bf198f:D14); sólo entonces se corta.
      // `height` evita que un texto largo abra páginas solas.
      const line = ({ text, size, font }: Renglon, alto: number) => {
        const width = labelTemplate.width - 10
        doc.font(font).fontSize(size)
        while (size > 5 && doc.widthOfString(text) > width) doc.fontSize((size -= 0.5))
        const renglon = doc.currentLineHeight(true)
        const pide = Math.round(doc.heightOfString(text, { width }) / renglon)
        const renglones = Math.max(1, Math.min(pide, Math.floor(alto / renglon)))
        const advance = renglones > 1 ? renglones * renglon : size * 1.15
        doc.text(text, position.x + 5, yOffset, { width, height: advance, ellipsis: true })
        yOffset += advance
      }

      // Generate barcode
      if (config.barcodeFormat !== 'NONE') {
        const barcodeData = config.barcodeFormat === 'GTIN' ? item.gtin : item.sku

        if (barcodeData && barcodeData.trim() !== '') {
          try {
            const barcodeFormat = getRecommendedBarcodeFormat(barcodeData)
            const barcodePNG = await generateBarcode({
              code: barcodeData,
              format: barcodeFormat,
              width: Math.floor(labelTemplate.width / 2.83465),
              height: 10,
              includeText: true,
            })

            // Proporcional a la etiqueta: 30 pt fijos se comían la mitad de una Zebra chica.
            const maxWidth = labelTemplate.width - 10
            const maxHeight = Math.min(30, labelTemplate.height * 0.4)
            // Alto real dibujado (el código suele limitarse por el ancho), para no dejar hueco.
            // Ancho y alto del PNG viven en su cabecera IHDR (bytes 16-23).
            const pngWidth = barcodePNG.readUInt32BE(16)
            const pngHeight = barcodePNG.readUInt32BE(20)
            const drawnHeight = Math.min(maxHeight, (maxWidth * pngHeight) / pngWidth)
            doc.image(barcodePNG, position.x + 5, yOffset, { fit: [maxWidth, drawnHeight] })

            yOffset += drawnHeight + 2
          } catch (error) {
            logger.error('Error generating barcode:', error)
          }
        }
      }

      const dice = renglonesQueCaben(renglonesDe(item, config), labelBottom - yOffset)
      dice.forEach((r, n) => line(r, labelBottom - yOffset - dice.slice(n + 1).reduce((suma, { size }) => suma + size, 0) * 1.15))

      labelIndex++
      totalLabelsGenerated++
    }
  }

  doc.end()

  const pdfBuffer = await new Promise<Buffer>(resolve => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
  })

  return {
    pdfBuffer,
    totalLabels: totalLabelsGenerated,
  }
}
