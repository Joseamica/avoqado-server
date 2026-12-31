jest.mock('@/services/dashboard/order.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/order.dashboard.service'),
  fetchOrdersExportPage: jest.fn(async () => []),
}))

import { fetchOrdersExportPage } from '@/services/dashboard/order.dashboard.service'
import { ordenes, ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'
import { KINDS_EXPORTE, obtenerExportador } from '@/services/exports/exportadores/registry'

const fila = {
  id: 'cord00000000000000000001',
  createdAt: new Date('2026-10-15T18:00:00Z'),
  orderNumber: 'ORD-1',
  type: 'DINE_IN',
  status: 'COMPLETED',
  servedBy: null,
  createdBy: { firstName: 'Ana', lastName: 'Ruiz' },
  table: { number: '7' },
  _count: { items: 3 },
  tipAmount: '10.50',
  total: '110.5',
  customerName: null,
  customer: null,
  orderCustomers: [],
  venue: { type: 'RESTAURANT' },
}
const v = (id: string, f: object = fila) => ORDENES_COLUMNAS.find(c => c.id === id)!.value(f as never)

describe('exportador ordenes', () => {
  it('las 11 columnas de siempre, en el mismo orden, y «Factura del cliente» al final', () => {
    expect(ORDENES_COLUMNAS.map(c => c.id)).toEqual([
      'createdAt',
      'orderId',
      'orderNumber',
      'type',
      'customerName',
      'tableName',
      'waiterName',
      'status',
      'productsCount',
      'tipAmount',
      'total',
      'factura',
    ])
    // Sin elegir columnas, el archivo de siempre.
    expect(ordenes.columnasPorDefecto).toEqual(ORDENES_COLUMNAS.map(c => c.id).slice(0, 11))
    expect(ORDENES_COLUMNAS.map(c => c.label)).toEqual([
      'Fecha',
      'ID',
      'Folio',
      'Tipo',
      'Cliente',
      'Mesa',
      'Mesero',
      'Estatus',
      'Productos',
      'Propina',
      'Total',
      'Factura del cliente',
    ])
    expect(ordenes).toMatchObject({ kind: 'ordenes', titulo: 'Órdenes', nombreArchivo: 'orders', permiso: 'orders:read' })
  })
  it('valores', () => {
    expect(v('waiterName')).toBe('Ana Ruiz')
    expect(v('tableName')).toBe('7')
    expect(v('productsCount')).toBe(3)
    expect(v('tipAmount')).toBe(10.5)
    expect(v('total')).toBe(110.5)
    expect(v('customerName')).toBe('')
    expect(v('waiterName', { ...fila, servedBy: { firstName: 'Luis', lastName: null } })).toBe('Luis')
  })
  it('«Factura del cliente»: la que cuenta, con su folio; vacía si no tiene (hz:eebc2dd4:D1)', () => {
    const f = (o: object) => ({
      id: 'a',
      serie: 'F',
      folio: '12',
      uuid: 'u-1',
      status: 'STAMPED',
      cancelStatus: null,
      replacesCfdiId: null,
      ...o,
    })
    const con = (...cfdis: object[]) => v('factura', { ...fila, cfdis })
    expect(v('factura')).toBe('')
    expect(con()).toBe('')
    expect(con(f({}))).toBe('F-12')
    expect(con(f({ serie: null, folio: null }))).toBe('u-1')
    expect(con(f({ status: 'CANCEL_REQUESTED' }))).toBe('F-12 (en cancelación)')
    // Sustituida: manda la nueva, vengan en el orden que vengan.
    expect(con(f({}), f({ id: 'b', folio: '13', replacesCfdiId: 'a' }))).toBe('F-13')
  })
  // hz:0dc01bdd:D8: el archivo decía `TAKEOUT` y `COMPLETED` donde la pantalla dice «Para llevar» y «Completado».
  it('«Tipo» y «Estatus» salen con el nombre de la pantalla, según el giro', () => {
    const tipo = (type: string, giro = 'RESTAURANT', orderNumber = 'ORD-1') =>
      v('type', { ...fila, type, orderNumber, venue: { type: giro } })
    expect(tipo('DINE_IN')).toBe('En el local')
    expect(tipo('TAKEOUT')).toBe('Para llevar')
    expect(['DELIVERY', 'PICKUP'].map(type => tipo(type))).toEqual(['Entrega', 'Recoger'])
    expect(tipo('TAKEOUT', 'RESTAURANT', 'FAST-1766')).toBe('Venta sin productos')
    expect(['CLOTHING', 'SALON', 'HOTEL'].map(giro => tipo('TAKEOUT', giro))).toEqual(['Venta', 'Cita/Orden', 'Reservación'])
    // Giros que sólo existen en `VenueType`: igual que `deriveBusinessCategory` del panel.
    expect(['TELECOMUNICACIONES', 'FITNESS_STUDIO', 'HOTEL_RESTAURANT'].map(giro => tipo('TAKEOUT', giro))).toEqual([
      'Venta',
      'Cita/Orden',
      'Para llevar',
    ])
    expect(tipo('MANUAL_ENTRY', 'SALON')).toBe('Registro directo')
    expect(tipo('TIPO_NUEVO')).toBe('TIPO_NUEVO')
    expect(['COMPLETED', 'CANCELLED', 'DELETED'].map(status => v('status', { ...fila, status }))).toEqual([
      'Completado',
      'Cancelado',
      'DELETED',
    ])
  })
  it('parsearFiltros acepta CSV y arreglos, y su propia salida; no exige fechas', () => {
    const f = ordenes.parsearFiltros({
      statuses: 'COMPLETED,PENDING',
      types: ['FAST'],
      search: '  mesa 4 ',
      startDate: '2026-10-01T06:00:00.000Z',
    })
    expect(f).toEqual({
      statuses: ['COMPLETED', 'PENDING'],
      types: ['FAST'],
      tableIds: undefined,
      staffIds: undefined,
      search: 'mesa 4',
      startDate: '2026-10-01T06:00:00.000Z',
      endDate: undefined,
    })
    expect(ordenes.parsearFiltros(f)).toEqual(f)
    expect(() => ordenes.parsearFiltros({ startDate: 'no' })).toThrow(/La fecha de inicio no es válida/)
  })
  it('parsearFiltros: «Con productos anulados» llega de la petición (1 / true) y el reintento lo guarda ya convertido (true)', () => {
    expect(ordenes.parsearFiltros({ withVoids: '1' }).withVoids).toBe(true)
    expect(ordenes.parsearFiltros({ withVoids: 'true' }).withVoids).toBe(true)
    const guardado = ordenes.parsearFiltros({ withVoids: '1' })
    expect(ordenes.parsearFiltros(JSON.parse(JSON.stringify(guardado))).withVoids).toBe(true) // el reintento (run.params)
    expect(ordenes.parsearFiltros({ withVoids: true }).withVoids).toBe(true)
    // sin el filtro, o con un valor raro: sigue sin filtro (no `false`: la llave no cambia lo que se guarda)
    for (const raw of [{}, { withVoids: 'x' }, { withVoids: false }, { withVoids: 'no' }]) {
      expect(ordenes.parsearFiltros(raw).withVoids).toBeUndefined()
    }
  })
  // hz:0dc01bdd:D7: el archivo traía todas las ventas aunque en pantalla se filtrara por importe o propina.
  it('parsearFiltros: importe y propina llegan de la petición como la lista, y el reintento lee lo ya guardado', () => {
    const f = ordenes.parsearFiltros({ totalOp: 'between', totalValue: '100', totalValue2: '250.5', tipOp: 'gt' })
    expect(f).toMatchObject({ total: { operator: 'between', value: 100, value2: 250.5 }, tip: { operator: 'gt' } })
    expect(ordenes.parsearFiltros(JSON.parse(JSON.stringify(f)))).toEqual(f) // el reintento (run.params)
    expect(ordenes.parsearFiltros({ total: 'x', totalOp: 'raro', tip: null })).toMatchObject({ total: undefined, tip: undefined })
  })
  it('autorizar: hoy no hay función de plan para órdenes', async () => {
    expect(await ordenes.autorizar({ venueId: 'v1', staffId: 's1', esSuperadmin: false, veContacto: true }, {})).toBeNull()
  })
  it('pagina pide por keyset con corte', async () => {
    const corte = new Date()
    const t = new Date('2026-10-05T00:00:00.000Z')
    await ordenes.pagina('v1', {}, corte, { createdAt: t.toISOString(), id: 'c2' }, 500)
    expect(fetchOrdersExportPage).toHaveBeenCalledWith(
      'v1',
      {},
      corte,
      { OR: [{ createdAt: { lt: t } }, { createdAt: t, id: { lt: 'c2' } }] },
      500,
    )
  })
  it('está registrado', () => {
    expect(obtenerExportador('ordenes')).toBe(ordenes)
    expect(KINDS_EXPORTE).toContain('ordenes')
  })
})
