/**
 * hz:fe08a09c:D3 — la columna «Fecha» de los archivos de Ventas, Pagos e Historial de inventario salía en hora universal:
 * una venta de las 20:30 en México se leía como las 02:30 del día siguiente. Va en la zona del negocio, como «Ventas detalladas».
 */
import { Prisma } from '@prisma/client'
import PDFDocument from 'pdfkit'
import { prismaMock } from '@tests/__helpers__/setup'
import type { ExportColumnDef } from '@/services/dashboard/export.helpers'
import { fetchOrdersForExport } from '@/services/dashboard/order.dashboard.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { cobros, COBROS_COLUMNAS, COBROS_POR_DEFECTO } from '@/services/exports/exportadores/cobros.exportador'
import { historialInventario, HISTORIAL_INVENTARIO_COLUMNAS } from '@/services/exports/exportadores/historialInventario.exportador'
import { ordenes, ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'

// Las 20:30 del 24 en CDMX = 02:30 UTC del 25.
const VENTA = new Date('2026-12-25T02:30:00.000Z')
const CORTE = new Date('2026-12-26T00:00:00.000Z')
const orden = { id: 'cord1', createdAt: VENTA, orderCustomers: [], venue: { type: 'RETAIL_STORE' } }
const pago = { id: 'cpay1', createdAt: VENTA, terminal: null, createdByDeviceUid: null }
const movimiento = {
  id: 'cmov1',
  createdAt: VENTA,
  type: 'SALE',
  quantity: new Prisma.Decimal(-1),
  previousStock: new Prisma.Decimal(1),
  newStock: new Prisma.Decimal(0),
  createdBy: null,
  inventory: { product: { name: 'Shampoo', sku: 'S-1', unit: 'UNIT', cost: new Prisma.Decimal(1) } },
}

const fecha = (columnas: ExportColumnDef<never>[], fila: unknown) => columnas.find(c => c.id === 'createdAt')!.value(fila as never)

const CASOS: Array<[string, ExportColumnDef<never>[], () => Promise<unknown[]>]> = [
  ['Ventas, en segundo plano', ORDENES_COLUMNAS as never, () => ordenes.pagina('v1', {}, CORTE, null, 500)],
  ['Ventas, descarga directa', ORDENES_COLUMNAS as never, () => fetchOrdersForExport('v1', {}, 500)],
  ['Pagos, en segundo plano', COBROS_COLUMNAS as never, () => cobros.pagina('v1', {}, CORTE, null, 500)],
  ['Pagos, descarga directa', COBROS_COLUMNAS as never, () => fetchPaymentsForExport('v1', {}, 500)],
  ['Historial de inventario', HISTORIAL_INVENTARIO_COLUMNAS as never, () => historialInventario.pagina('v1', {}, CORTE, null, 500)],
]

describe('«Fecha» de los archivos: la hora del negocio', () => {
  beforeEach(() => {
    prismaMock.order.findMany.mockResolvedValue([orden] as never)
    prismaMock.payment.findMany.mockResolvedValue([pago] as never)
    prismaMock.inventoryMovement.findMany.mockResolvedValue([movimiento] as never)
    prismaMock.rawMaterialMovement.findMany.mockResolvedValue([] as never)
  })

  describe.each(CASOS)('%s', (_nombre, columnas, leer) => {
    it.each([
      ['America/Mexico_City', '2026-12-24 20:30:00'],
      ['America/Tijuana', '2026-12-24 18:30:00'], // otro negocio, otra hora
      ['GMT-6', '2026-12-24 20:30:00'], // zona guardada que no existe: CDMX, y el archivo sale
      [null, '2026-12-24 20:30:00'],
    ])('con la zona %s sale %s', async (timezone, esperada) => {
      prismaMock.venue.findUnique.mockResolvedValue({ timezone } as never)
      const filas = await leer()
      expect(filas).toHaveLength(1)
      expect(fecha(columnas, filas[0])).toBe(esperada)
    })
  })

  // El orden y las páginas siguen con el instante exacto: sólo cambia lo que se escribe en la celda.
  it('el cursor de las páginas no cambia', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' } as never)
    for (const exp of [ordenes, cobros, historialInventario]) {
      const [fila] = await exp.pagina('v1', {}, CORTE, null, 500)
      expect(exp.cursorDe(fila as never).createdAt).toBe('2026-12-25T02:30:00.000Z')
    }
  })

  // Mismo reparto que `encodePdf`. La fecha se cortaba («2026-12-24T20:40:…»), y «Tarjeta de crédito» quedaba en «Tarjeta de…».
  it.each([
    [
      'Ventas',
      ORDENES_COLUMNAS as ExportColumnDef<never>[],
      { createdAt: '2026-12-24 20:30:00', type: 'Venta sin productos', status: 'En Preparación' },
    ],
    [
      'Pagos',
      COBROS_POR_DEFECTO as ExportColumnDef<never>[],
      {
        createdAt: '2026-12-24 20:30:00',
        method: 'Transferencia bancaria',
        cardBrand: 'MASTERCARD',
        last4: 'Últimos 4',
        status: 'Reembolsado',
      },
    ],
    [
      'Pagos con «Aparato»',
      COBROS_COLUMNAS.filter(c => c.id !== 'workOrder') as ExportColumnDef<never>[],
      { createdAt: '2026-12-24 20:30:00', method: 'Tarjeta de crédito', status: 'Reembolsado' },
    ],
    [
      'Pagos con «Encargo»', // «Abono de encargo E-0142» va en dos líneas (`pdfAjustar`)
      COBROS_COLUMNAS.filter(c => c.id !== 'device') as ExportColumnDef<never>[],
      { createdAt: '2026-12-24 20:30:00', method: 'Tarjeta de crédito', workOrder: 'Encargo E-0142', status: 'Reembolsado' },
    ],
  ])('en el PDF de %s, con todas sus columnas, caben enteros', (_nombre, columnas, textos) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 32 })
    const total = columnas.reduce((a, c) => a + (c.pdfAncho ?? 1), 0)
    const cortados = Object.entries(textos).filter(([id, texto]) => {
      const celda = ((doc.page.width - 64) * (columnas.find(c => c.id === id)!.pdfAncho ?? 1)) / total - 8
      return doc.fontSize(7).widthOfString(texto) > celda
    })
    expect(cortados).toEqual([])
  })
})
