/**
 * La remisión de un traslado (CEDIS fase 2, hz:5e629f81:D4). pdfkit comprime el contenido, así que se prueba con lo que se le pasa a
 * cada `text()`, y el número de hojas con el propio documento.
 */
import { writeFileSync } from 'node:fs'
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import PDFDocument from 'pdfkit'
import { pintarRemision, type Remision, type RenglonDeRemision } from '@/services/dashboard/interVenueTransferRemission'

const D = (n: number | string) => new Decimal(n)
const renglon = (r: Partial<RenglonDeRemision>): RenglonDeRemision => ({
  insumo: 'Huevo',
  ubicacion: 'A1-P2',
  area: null,
  unit: Unit.KILOGRAM,
  cantidadBase: D(1),
  presentacion: null,
  enPresentacion: null,
  precio: null,
  importe: null,
  ...r,
})
const remision = (renglones: RenglonDeRemision[], resto: Partial<Remision> = {}): Remision => ({
  numero: 'TR-20261215-ABCD1234',
  // 00:30 UTC del 16 = 18:30 del 15 en México: la fecha es la del almacén, no la del servidor.
  fecha: new Date('2026-12-16T00:30:00Z'),
  zona: 'America/Mexico_City',
  origen: 'Almacén central',
  destino: 'Tienda Centro',
  referencia: null,
  notas: null,
  renglones,
  ...resto,
})
const KILO = renglon({
  area: 'Cafetería',
  cantidadBase: D('50.5'),
  presentacion: 'kilo',
  enPresentacion: D('50.5'),
  precio: D(35),
  importe: D(1767.5),
})
const CONO = renglon({
  area: 'Cocina',
  cantidadBase: D('3.66'),
  presentacion: 'cono',
  enPresentacion: D(2),
  precio: D(60),
  importe: D(120),
})
const CAJA = renglon({
  area: 'Pastelería',
  cantidadBase: D('43.92'),
  presentacion: 'caja',
  enPresentacion: D(2),
  precio: D(600),
  importe: D(1200),
})

async function leer(r: Remision) {
  const text = jest.spyOn(PDFDocument.prototype, 'text')
  const hojas = jest.spyOn(PDFDocument.prototype, 'addPage')
  try {
    const pdf = await pintarRemision(r)
    if (process.env.GUARDAR_PDF) writeFileSync(`${process.env.GUARDAR_PDF}/${r.numero}.pdf`, pdf)
    return { pdf, textos: text.mock.calls.map(c => String(c[0])), hojas: hojas.mock.calls.length }
  } finally {
    text.mockRestore()
    hojas.mockRestore()
  }
}

describe('la remisión dice lo que salió', () => {
  it('agrupa por área con su subtotal, y el total es la suma de lo impreso', async () => {
    const { pdf, textos } = await leer(remision([KILO, CONO, CAJA]))
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF')
    expect(textos).toEqual(
      expect.arrayContaining([
        'REMISIÓN',
        'Traslado TR-20261215-ABCD1234',
        'Almacén central',
        'Tienda Centro',
        'Cafetería',
        '50.5 kilo',
        '2 cono\n3.66 kg',
        '2 caja\n43.92 kg',
        'A1-P2',
        'Subtotal Pastelería',
        '$1,200.00',
        'Total',
        '$3,087.50',
        'Precios con IVA incluido. Este documento no es una factura.',
        'Entregó (nombre y firma)',
        'Recibió (nombre y firma)',
      ]),
    )
    expect(textos.find(t => t.startsWith('Salió el'))).toMatch(/15 de diciembre de 2026.*6:30/)
  })

  it('sin ningún precio sale sin columnas de dinero y sin hablar de IVA', async () => {
    const { textos } = await leer(remision([renglon({ cantidadBase: D(5) })]))
    expect(textos).toContain('5 kg')
    expect(textos).toContain('Este documento no es una factura.')
    expect(textos.join('|')).not.toMatch(/\$|P\/U|Importe|Total|Sin área/)
  })

  it('con precio sólo en algunos, lo dice en el renglón y en el total', async () => {
    const { textos } = await leer(remision([CAJA, renglon({ insumo: 'Servilleta', area: null, cantidadBase: D(3) })]))
    expect(textos).toEqual(expect.arrayContaining(['Sin precio', 'Sin área', 'Total de lo que tiene precio', '$1,200.00']))
    expect(textos).not.toContain('Subtotal sin área')
  })

  it('un precio en cero es un precio: $0.00, no «Sin precio»', async () => {
    const { textos } = await leer(remision([renglon({ presentacion: 'caja', enPresentacion: D(1), precio: D(0), importe: D(0) })]))
    expect(textos.filter(t => t === '$0.00')).toHaveLength(3)
    expect(textos).not.toContain('Sin precio')
  })

  it('si salió en kilos y no en cajas enteras, dice los kilos y que el precio es por caja', async () => {
    const { textos } = await leer(
      remision([renglon({ cantidadBase: D(20), presentacion: 'caja', enPresentacion: null, precio: D(600), importe: D('546.45') })]),
    )
    expect(textos).toEqual(expect.arrayContaining(['20 kg', '$600.00\npor caja', '$546.45']))
  })

  it('«cafetería» y «Cafetería» son la misma área, y lo que no dice área va al final', async () => {
    const { textos } = await leer(remision([renglon({ insumo: 'Sal' }), KILO, { ...CONO, area: 'cafetería' }, CAJA]))
    const titulos = textos.filter(t => ['Cafetería', 'cafetería', 'Pastelería', 'Sin área'].includes(t))
    expect(titulos).toEqual(['Cafetería', 'Pastelería', 'Sin área'])
    expect(textos).toContain('$1,887.50')
  })

  it('con muchos renglones sigue en otra hoja, con sus títulos y el número de hoja', async () => {
    const muchos = Array.from({ length: 60 }, (_, i) => ({
      ...CAJA,
      insumo: `Insumo con un nombre bastante largo para dos líneas ${i + 1}`,
    }))
    const { textos, hojas } = await leer(remision(muchos, { numero: 'TR-LARGA', notas: 'Entregar por la puerta de atrás.' }))
    const paginas = textos.filter(t => t.includes('Generado por Avoqado'))
    expect(hojas).toBeGreaterThan(1)
    // El pie no abre hojas de más: una por cada hoja, ni una menos ni una en blanco.
    expect(paginas).toHaveLength(hojas)
    expect(paginas.at(-1)).toContain(`Página ${hojas} de ${hojas}`)
    expect(textos.filter(t => t === 'Cantidad').length).toBeGreaterThanOrEqual(hojas - 1)
    expect(textos).toContain('$72,000.00')
  })
})
