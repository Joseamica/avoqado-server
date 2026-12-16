import type { Unit } from '@prisma/client'
import type { Decimal } from '@prisma/client/runtime/library'
import PDFDocument from 'pdfkit'
import { conMiles } from '../../utils/conMiles'
import { zonaValida } from '../../utils/datetime'
import { getUnitAbbreviation } from '../labels/labelPdfRenderer'
import { fuentesDelPdf } from '../shared/fuentesDelPdf'

/** Un renglón tal como SALIÓ del almacén (nunca lo pedido). `enPresentacion` null = salió en la unidad base («20 kg»). */
export interface RenglonDeRemision {
  insumo: string
  ubicacion: string | null
  area: string | null
  unit: Unit
  cantidadBase: Decimal
  presentacion: string | null
  enPresentacion: Decimal | null
  precio: Decimal | null
  importe: Decimal | null
}

export interface Remision {
  numero: string
  fecha: Date
  zona: string | null
  origen: string
  destino: string
  referencia: string | null
  notas: string | null
  renglones: RenglonDeRemision[]
}

type Grupo = { area: string | null; renglones: RenglonDeRemision[] }

/** Un grupo por área, en el orden en que se capturaron; «cafetería» y «Cafetería» son la misma. Lo que no dice área va al final. */
function porArea(renglones: RenglonDeRemision[]): Grupo[] {
  const grupos = new Map<string, Grupo>()
  for (const r of renglones) {
    const llave = r.area?.toLocaleLowerCase('es-MX') ?? ''
    const grupo = grupos.get(llave) ?? { area: r.area, renglones: [] }
    grupo.renglones.push(r)
    grupos.set(llave, grupo)
  }
  return [...grupos.values()].sort((a, b) => Number(a.area === null) - Number(b.area === null))
}

const pesos = (monto: Decimal) => `$${conMiles(monto.toFixed(2))}`
const numero = (cantidad: Decimal) => conMiles(cantidad.toString())
/** La suma de lo que sí tiene precio; `null` si nada lo tiene. */
const suma = (renglones: RenglonDeRemision[]) =>
  renglones.reduce<Decimal | null>((total, r) => (r.importe === null ? total : (total?.add(r.importe) ?? r.importe)), null)

const IZQUIERDA = 50
const DERECHA = 562
/** Hasta aquí se pinta; abajo va el pie fijo. */
const FONDO = 706

/**
 * La remisión de un traslado (CEDIS fase 2, hz:5e629f81:D4): lo que salió, para qué área y a cuánto. No es una factura y no cambia el
 * costo. Sin ningún precio de surtido sale sin las columnas de dinero. Reimprimirla da lo mismo: todo viene congelado del despacho.
 */
export async function pintarRemision(remision: Remision): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'LETTER', margin: 50, bufferPages: true, info: { Title: `Remisión ${remision.numero}` } })
  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))
  const listo = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })
  const fuente = fuentesDelPdf(doc)

  const total = suma(remision.renglones)
  const conDinero = total !== null
  const faltanPrecios = conDinero && remision.renglones.some(r => r.importe === null)
  const columnas = conDinero
    ? [
        { titulo: 'Insumo', x: IZQUIERDA, ancho: 172, align: 'left' as const },
        { titulo: 'Ubicación', x: 228, ancho: 78, align: 'left' as const },
        { titulo: 'Cantidad', x: 312, ancho: 94, align: 'right' as const },
        { titulo: 'P/U', x: 412, ancho: 66, align: 'right' as const },
        { titulo: 'Importe', x: 484, ancho: 78, align: 'right' as const },
      ]
    : [
        { titulo: 'Insumo', x: IZQUIERDA, ancho: 270, align: 'left' as const },
        { titulo: 'Ubicación', x: 330, ancho: 110, align: 'left' as const },
        { titulo: 'Cantidad', x: 446, ancho: 116, align: 'right' as const },
      ]

  doc.font(fuente.negrita).fontSize(18).text('REMISIÓN', IZQUIERDA, 50)
  doc.font(fuente.normal).fontSize(10)
  doc.text(`Traslado ${remision.numero}`)
  const zona = zonaValida(remision.zona)
  doc.text(`Salió el ${remision.fecha.toLocaleString('es-MX', { timeZone: zona, dateStyle: 'long', timeStyle: 'short' })}`)
  if (remision.referencia) doc.text(`Referencia: ${remision.referencia}`)
  doc.moveDown(0.6)
  doc.font(fuente.negrita).text('De: ', { continued: true }).font(fuente.normal).text(remision.origen)
  doc.font(fuente.negrita).text('Para: ', { continued: true }).font(fuente.normal).text(remision.destino)
  let y = doc.y + 14

  const encabezado = () => {
    doc.font(fuente.negrita).fontSize(9)
    for (const c of columnas) doc.text(c.titulo, c.x, y, { width: c.ancho, align: c.align })
    y += 14
    doc.moveTo(IZQUIERDA, y).lineTo(DERECHA, y).lineWidth(0.7).stroke('#000')
    y += 6
  }
  /** Si no cabe, sigue en otra hoja con sus títulos. */
  const apartar = (alto: number, conTitulos = true) => {
    if (y + alto <= FONDO) return
    doc.addPage()
    y = 50
    if (conTitulos) encabezado()
  }
  encabezado()

  const grupos = porArea(remision.renglones)
  const diceArea = grupos.some(g => g.area !== null)
  for (const grupo of grupos) {
    const celdasDe = (r: RenglonDeRemision) => {
      const base = `${numero(r.cantidadBase)} ${getUnitAbbreviation(r.unit)}`
      // Debajo va su equivalencia; con «kilo» (que vale 1) sería repetir lo mismo.
      const cantidad =
        r.enPresentacion === null
          ? base
          : `${numero(r.enPresentacion)} ${r.presentacion}${r.enPresentacion.equals(r.cantidadBase) ? '' : `\n${base}`}`
      // Salió en kilos pero el precio es «por caja»: sin decirlo, 20 kg × $600 no daría el importe.
      const precio = r.precio === null ? 'Sin precio' : pesos(r.precio) + (r.enPresentacion === null ? `\npor ${r.presentacion}` : '')
      return [r.insumo, r.ubicacion ?? '', cantidad, ...(conDinero ? [precio, r.importe === null ? '' : pesos(r.importe)] : [])]
    }
    const altoDe = (celdas: string[]) => {
      doc.font(fuente.normal).fontSize(9)
      return Math.max(...celdas.map((texto, i) => doc.heightOfString(texto || ' ', { width: columnas[i].ancho }))) + 6
    }
    if (diceArea) {
      // El nombre del área nunca se queda solo al pie de la hoja: va con su primer renglón.
      apartar(18 + altoDe(celdasDe(grupo.renglones[0])))
      doc
        .font(fuente.negrita)
        .fontSize(10)
        .text(grupo.area ?? 'Sin área', IZQUIERDA, y, { width: DERECHA - IZQUIERDA })
      y = doc.y + 4
    }
    for (const renglon of grupo.renglones) {
      const celdas = celdasDe(renglon)
      const alto = altoDe(celdas)
      apartar(alto)
      doc.font(fuente.normal).fontSize(9)
      celdas.forEach((texto, i) => doc.text(texto, columnas[i].x, y, { width: columnas[i].ancho, align: columnas[i].align }))
      y += alto
    }
    const delArea = suma(grupo.renglones)
    if (diceArea && grupos.length > 1 && delArea !== null) {
      apartar(18)
      doc.font(fuente.negrita).fontSize(9)
      doc.text(`Subtotal ${grupo.area ?? 'sin área'}`, IZQUIERDA, y, { width: 420, align: 'right' })
      doc.text(pesos(delArea), 476, y, { width: DERECHA - 476, align: 'right' })
      y = doc.y + 4
    }
    y += 6
  }

  // Total, leyenda y firmas van juntos: una hoja de firmas sin su total no sirve para entregar.
  const notas = remision.notas?.trim()
  doc.font(fuente.normal).fontSize(9)
  const altoNotas = notas ? doc.heightOfString(`Notas: ${notas}`, { width: DERECHA - IZQUIERDA }) + 10 : 0
  if (notas) {
    apartar(Math.min(altoNotas, FONDO - 50), false)
    doc.text(`Notas: ${notas}`, IZQUIERDA, y, { width: DERECHA - IZQUIERDA })
    y = doc.y + 10
  }
  apartar((conDinero ? 26 : 0) + 20 + 70, false)
  if (total !== null) {
    doc.moveTo(IZQUIERDA, y).lineTo(DERECHA, y).lineWidth(0.7).stroke('#000')
    y += 8
    doc.font(fuente.negrita).fontSize(12)
    doc.text(faltanPrecios ? 'Total de lo que tiene precio' : 'Total', IZQUIERDA, y, { width: 400, align: 'right' })
    doc.text(pesos(total), 456, y, { width: DERECHA - 456, align: 'right' })
    y += 18
  }
  doc.font(fuente.normal).fontSize(8)
  doc.text(`${conDinero ? 'Precios con IVA incluido. ' : ''}Este documento no es una factura.`, IZQUIERDA, y, {
    width: DERECHA - IZQUIERDA,
    align: conDinero ? 'right' : 'left',
  })
  y += 56
  doc.lineWidth(0.5)
  for (const [texto, x] of [
    ['Entregó', 70],
    ['Recibió', 342],
  ] as const) {
    doc
      .moveTo(x, y)
      .lineTo(x + 200, y)
      .stroke('#000')
    doc.fontSize(9).text(`${texto} (nombre y firma)`, x, y + 4, { width: 200, align: 'center' })
  }

  const { count } = doc.bufferedPageRange()
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i)
    doc.font(fuente.normal).fontSize(8)
    doc.text(`Remisión ${remision.numero} · Página ${i + 1} de ${count} · Generado por Avoqado`, IZQUIERDA, 722, {
      width: DERECHA - IZQUIERDA,
      align: 'center',
      lineBreak: false,
    })
  }
  doc.end()
  return listo
}
