jest.mock('@/services/dashboard/payment.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/payment.dashboard.service'),
  fetchPaymentsExportPage: jest.fn(async () => []),
}))

import { fetchPaymentsExportPage, PAYMENTS_EXPORT_SELECT } from '@/services/dashboard/payment.dashboard.service'
import { construirWhereKeyset } from '@/services/exports/exportadores/comun'
import { cobros, COBROS_COLUMNAS, COBROS_POR_DEFECTO } from '@/services/exports/exportadores/cobros.exportador'
import { obtenerExportador } from '@/services/exports/exportadores/registry'

/** Deja de una fila sólo las llaves que pide el select (un nivel de relaciones), como haría Prisma. */
function proyectar(fila: Record<string, any>, select: Record<string, any>): Record<string, any> {
  return Object.fromEntries(
    Object.entries(select).map(([k, v]) => [k, v === true ? fila[k] : fila[k] == null ? fila[k] : proyectar(fila[k], v.select)]),
  )
}

// Una fila como la devuelve el GET viejo (`include`): TODAS las columnas del cobro + relaciones + la orden.
const filaCompleta = {
  id: 'cpay00000000000000000001',
  venueId: 'v1',
  orderId: 'o1',
  createdAt: new Date('2026-10-15T18:00:00Z'),
  updatedAt: new Date(),
  method: 'CREDIT_CARD',
  source: 'TPV',
  cardBrand: 'VISA',
  maskedPan: '411111******4242',
  processorData: { isInternational: 'true' },
  amount: '150.00',
  tipAmount: '15.00',
  status: 'COMPLETED',
  referenceNumber: 'R1',
  authorizationNumber: 'A1',
  feeAmount: '3.1',
  processedBy: { firstName: 'Ana', lastName: 'López' },
  merchantAccount: null,
  ecommerceMerchant: { channelName: 'Tienda en línea' },
  order: { id: 'o1', table: { number: '7' } },
}

describe('exportador cobros', () => {
  it('las 13 columnas del exporte de hoy, en el mismo orden, + «Aparato» (30-nov) y «Encargo», que el GET viejo NO da sin pedirlas', () => {
    expect(COBROS_POR_DEFECTO.map(c => c.id)).toEqual([
      'createdAt',
      'paymentId',
      'waiterName',
      'merchantAccount',
      'method',
      'source',
      'international',
      'cardBrand',
      'last4',
      'amount',
      'tipAmount',
      'totalAmount',
      'status',
    ])
    expect(COBROS_COLUMNAS.map(c => c.id)).toEqual([
      'createdAt',
      'paymentId',
      'waiterName',
      'merchantAccount',
      'device',
      'method',
      'workOrder',
      'source',
      'international',
      'cardBrand',
      'last4',
      'amount',
      'tipAmount',
      'totalAmount',
      'status',
    ])
    expect(cobros).toMatchObject({ kind: 'cobros', titulo: 'Pagos', nombreArchivo: 'payments', permiso: 'payments:read' })
  })
  it('🔴 paridad: la fila angosta del exporte nuevo da los MISMOS valores que la fila completa del GET viejo', () => {
    const angosta = proyectar(filaCompleta, PAYMENTS_EXPORT_SELECT as any)
    for (const c of COBROS_COLUMNAS) expect([c.id, c.value(angosta as never)]).toEqual([c.id, c.value(filaCompleta as never)])
  })
  it('valores: comercio en línea de respaldo, internacional en true o "true", total y últimos 4', () => {
    const v = (id: string) => COBROS_COLUMNAS.find(c => c.id === id)!.value(filaCompleta as never)
    expect(v('merchantAccount')).toBe('Tienda en línea')
    expect(v('international')).toBe('Sí')
    expect(v('totalAmount')).toBe(165)
    expect(v('last4')).toBe('4242')
    expect(v('waiterName')).toBe('Ana López')
    expect(v('device')).toBe('')
    const conAparato = { ...filaCompleta, device: { id: 't1', name: 'Caja 1' } }
    expect(COBROS_COLUMNAS.find(c => c.id === 'device')!.value(conAparato as never)).toBe('Caja 1')
    const trasladada = { ...filaCompleta, device: { id: 'cterminal00000000000000a9f3', name: null } }
    expect(COBROS_COLUMNAS.find(c => c.id === 'device')!.value(trasladada as never)).toBe('Aparato trasladado · a9f3')
    // El nombre lo escribe el negocio: no puede entrar al CSV como fórmula.
    const formula = { ...filaCompleta, device: { id: 't3', name: '=HYPERLINK("x")' } }
    expect(COBROS_COLUMNAS.find(c => c.id === 'device')!.value(formula as never)).toBe(`'=HYPERLINK("x")`)
    // Sin `columns`, el POST nuevo y el GET viejo dan las 13 de siempre.
    expect(cobros.columnasPorDefecto).toEqual(COBROS_POR_DEFECTO.map(c => c.id))
    expect(cobros.columnasPorDefecto).not.toContain('device')
  })
  // Decía CASH, COMPLETED y 390.58000000000004: el archivo lo abre el dueño, y en la pantalla lee «Efectivo», «Completado» y $390.58.
  it('🔴 Método y Estatus dicen lo de la pantalla, y el total no trae decimales de más', () => {
    const v = (id: string, fila: object) => COBROS_COLUMNAS.find(c => c.id === id)!.value({ ...filaCompleta, ...fila } as never)
    expect(v('method', {})).toBe('Tarjeta de crédito')
    expect(v('method', { method: 'CASH' })).toBe('Efectivo')
    expect(v('method', { method: 'OTHER', tenderType: { systemKind: 'STORE_CREDIT' } })).toBe('Saldo a favor')
    expect(v('status', {})).toBe('Completado')
    expect(v('status', { type: 'REFUND' })).toBe('Reembolsado') // la pestaña donde sale
    expect(v('status', { status: 'FAILED' })).toBe('Fallido')
    // hz:2949dded:D4: un reembolso que falló o sigue en proceso no devolvió nada, aunque salga en la pestaña «Reembolsadas».
    expect(v('status', { type: 'REFUND', status: 'FAILED' })).toBe('Fallido')
    expect(v('status', { type: 'REFUND', status: 'PROCESSING' })).toBe('En proceso')
    expect(v('status', { status: 'REFUNDED' })).toBe('Reembolsado') // el histórico
    expect(v('totalAmount', { amount: '325.48', tipAmount: '65.10' })).toBe(390.58)
  })
  it('parsearFiltros acepta CSV (del DASHBOARD) y arreglos, y su propia salida; no exige fechas (como hoy)', () => {
    const f = cobros.parsearFiltros({
      merchantAccountIds: 'a,b',
      methods: ['CASH'],
      sources: 'TPV',
      staffIds: '',
      search: ' 1234 ',
      startDate: '2026-10-01T06:00:00.000Z',
    })
    expect(f).toEqual({
      merchantAccountIds: ['a', 'b'],
      methods: ['CASH'],
      sources: ['TPV'],
      staffIds: undefined,
      deviceIds: undefined,
      search: '1234',
      startDate: '2026-10-01T06:00:00.000Z',
      endDate: undefined,
    })
    expect(cobros.parsearFiltros({ deviceIds: 't1,none' }).deviceIds).toEqual(['t1', 'none'])
    expect(() => cobros.parsearFiltros({ endDate: 'ayer' })).toThrow(/La fecha de fin no es válida/)
    expect(cobros.parsearFiltros(f)).toEqual(f)
    expect(cobros.parsearFiltros(undefined)).toEqual(expect.objectContaining({ startDate: undefined }))
  })
  // hz:fe08a09c:D1: el archivo traía todos los pagos aunque en pantalla se filtrara por importe, internacional, marca o pestaña.
  it('parsearFiltros: importes, internacional, marca y pestaña llegan como en la lista, y el reintento lee lo ya guardado', () => {
    const f = cobros.parsearFiltros({
      subtotalOp: 'gt',
      subtotalValue: '0',
      tipOp: 'eq',
      tipValue: '10.25',
      totalOp: 'between',
      totalValue: '100',
      totalValue2: '250.5',
      international: 'yes',
      cardBrands: 'VISA,MASTERCARD',
      statusTab: 'completed',
    })
    expect(f).toMatchObject({
      subtotal: { operator: 'gt', value: 0 },
      tip: { operator: 'eq', value: 10.25 },
      total: { operator: 'between', value: 100, value2: 250.5 },
      international: ['yes'],
      cardBrands: ['VISA', 'MASTERCARD'],
      statusTab: 'completed',
    })
    expect(cobros.parsearFiltros(JSON.parse(JSON.stringify(f)))).toEqual(f) // el reintento (run.params)
    // Un pedido guardado antes de estos filtros sale como hoy: sin ninguno.
    const viejo = cobros.parsearFiltros({ methods: 'CASH', statusTab: 'all' })
    expect(JSON.parse(JSON.stringify(viejo))).toEqual({ methods: ['CASH'] })
  })
  it('autorizar: hoy no hay función de plan para cobros', async () => {
    expect(await cobros.autorizar({ venueId: 'v1', staffId: 's1', esSuperadmin: false, veContacto: true }, {})).toBeNull()
  })
  it('pagina pide por keyset', async () => {
    const corte = new Date()
    const cursor = { createdAt: '2026-10-15T18:00:00.000Z', id: 'cpay2' }
    await cobros.pagina('v1', {}, corte, cursor, 500)
    expect(fetchPaymentsExportPage).toHaveBeenCalledWith('v1', {}, corte, construirWhereKeyset(cursor), 500)
  })
  it('está registrado', () => {
    expect(obtenerExportador('cobros')?.kind).toBe('cobros')
  })
})
