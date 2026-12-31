/** hz:e255fb63:D1: los archivos no pasan por `res.json`, así que cada uno decide aquí qué hace sin «Ver teléfono y correo del cliente». */
jest.unmock('@/services/dashboard/activity-log.service')
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn(async () => false) }))
jest.mock('@/services/exports/exportRun.service', () => ({ exportRunService: { pedir: jest.fn() } }))
jest.mock('@/jobs/export-runner.job', () => ({ exportRunnerJob: { despertar: jest.fn() } }))
jest.mock('@/services/privateStorage.service', () => ({ signPrivateAttachmentUrl: jest.fn(async () => 'https://firmada') }))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(async () => false), esSuperadminReal: jest.fn() }))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  resolveRequestVenueId: (req: any) => req.params.venueId,
  resolveUserRoleForVenue: jest.fn(async () => ({ role: 'ADMIN' })),
}))

import { exportActivityLog } from '@/controllers/dashboard/activityLog.dashboard.controller'
import { descargarExporte, pedirExporte } from '@/controllers/dashboard/exports.dashboard.controller'
import { exportOrdersData } from '@/controllers/dashboard/order.dashboard.controller'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { ordenes } from '@/services/exports/exportadores/ordenes.exportador'
import { exportRunService } from '@/services/exports/exportRun.service'
import { streamGiftCardBalancesCsv } from '@/services/giftCards/giftCardReports.service'
import { prismaMock } from '@tests/__helpers__/setup'

const TELEFONO = '5512345678'
const CORREO = 'ana@correo.mx'
const puede = (si: boolean) => (tienePermisoEnVenue as jest.Mock).mockResolvedValue(si)
const respuesta = () => {
  const r: any = { statusCode: 200, setHeader: jest.fn(), send: jest.fn((b: Buffer) => (r.archivo = b.toString())) }
  r.status = jest.fn((c: number) => ((r.statusCode = c), r))
  r.json = jest.fn((b: any) => ((r.body = b), r))
  return r
}
const peticion = (o: object = {}) =>
  ({ params: { venueId: 'v1', kind: 'ordenes', runId: 'run1' }, query: {}, authContext: { userId: 's1' }, ...o }) as any
const venta = {
  id: 'o1',
  createdAt: new Date('2026-12-01T18:00:00Z'),
  orderNumber: 'ORD-1',
  type: 'DINE_IN',
  status: 'COMPLETED',
  customerName: null,
  customer: { firstName: TELEFONO, lastName: null },
  orderCustomers: [],
  venue: { type: 'RESTAURANT' },
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  puede(false)
  prismaMock.order.findMany.mockResolvedValue([venta])
  prismaMock.order.count.mockResolvedValue(1)
})
afterEach(() => delete process.env.CONTACTO_SE_PUEDE_OCULTAR)

const nombre = (f: any) => ordenes.columnas.find(c => c.id === 'customerName')!.value(f)
const pagina = async (raw: object) => ordenes.pagina('v1', ordenes.parsearFiltros(raw), new Date(), null, 10)
const pedirVentas = async () => {
  ;(exportRunService.pedir as jest.Mock).mockResolvedValue({ tipo: 'encolado', runId: 'run1', formato: 'csv' })
  // El cliente no decide: lo que mande en `sinContacto` se pisa.
  const body = { format: 'csv', columns: ['customerName'], filters: { search: '1234', sinContacto: false } }
  await pedirExporte(peticion({ body }), respuesta(), jest.fn())
  return (exportRunService.pedir as jest.Mock).mock.calls[0][0].filtros
}
const descargar = async (params: object) => {
  const run = {
    id: 'run1',
    venueId: 'v1',
    kind: 'ordenes',
    status: 'READY',
    filePath: 'x.csv',
    fileName: 'x.csv',
    columns: ['customerName'],
  }
  prismaMock.exportRun.findFirst.mockResolvedValue({ ...run, params, expiresAt: new Date(Date.now() + 3600_000) })
  const r = respuesta()
  await descargarExporte(peticion(), r, jest.fn())
  return r
}

describe('exporte de ventas en segundo plano', () => {
  it('el pedido guarda que quien lo pidió no ve el contacto', async () => {
    expect((await pedirVentas()).sinContacto).toBe(true)
  })

  it('con esa marca la búsqueda es la exacta y el teléfono puesto como nombre sale «Cliente»', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'c1' }])
    const [fila] = await pagina({ search: '1234', sinContacto: true })
    expect(nombre(fila)).toBe('Cliente')
    expect(JSON.stringify(prismaMock.order.findMany.mock.calls[0][0].where)).toContain('{"id":{"in":["c1"]}}')
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'c1' }])
    await ordenes.contar('v1', ordenes.parsearFiltros({ search: '1234', sinContacto: true }), new Date())
    expect(JSON.stringify(prismaMock.order.count.mock.calls[0][0].where)).toContain('{"id":{"in":["c1"]}}')
  })

  it('el archivo que armó quien sí lo ve no lo baja quien no; el suyo, sí', async () => {
    expect((await descargar({})).statusCode).toBe(403)
    expect((await descargar({ sinContacto: true })).body.success).toBe(true)
    puede(true)
    expect((await descargar({})).body.success).toBe(true)
  })

  it('con el permiso o apagado: los mismos filtros y las mismas filas de siempre', async () => {
    puede(true)
    expect(await pedirVentas()).not.toHaveProperty('sinContacto')
    puede(false)
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    ;(exportRunService.pedir as jest.Mock).mockClear()
    expect(await pedirVentas()).not.toHaveProperty('sinContacto')
    expect((await descargar({})).statusCode).toBe(200)
    const [fila] = await pagina({ search: '1234' })
    expect(nombre(fila)).toBe(TELEFONO)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('archivos que se arman en la misma petición', () => {
  const ventas = async () => {
    const r = respuesta()
    await exportOrdersData(peticion({ query: { format: 'csv', columns: 'customerName' } }), r, jest.fn())
    return r.archivo as string
  }
  const bitacora = async () => {
    const data = { phone: { old: TELEFONO, new: '5599998888' }, email: CORREO, motivo: 'corrección' }
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Sucursal Centro', timezone: 'America/Mexico_City' })
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    prismaMock.activityLog.count.mockResolvedValue(1)
    prismaMock.activityLog.findMany.mockResolvedValue([
      { id: 'a1', createdAt: new Date(), action: 'CUSTOMER_UPDATED', entity: 'Customer', entityId: 'c1', data, staff: null },
    ])
    const r = respuesta()
    await exportActivityLog(peticion({ query: { format: 'csv', columns: 'summary,dataJson' } }), r, jest.fn())
    return r.archivo as string
  }
  const tarjetas = async (sinContacto?: boolean) => {
    const t = { id: 'g1', codeLast4: 'AAAA', status: 'ACTIVE', initialAmount: 5, balance: 5, activatedAt: null, expiresAt: null }
    prismaMock.giftCard.findMany.mockResolvedValueOnce([
      { ...t, customerId: 'c1', recipientName: CORREO, purchaserName: 'Luis', orderItem: null },
    ])
    prismaMock.customer.findMany.mockResolvedValueOnce([{ id: 'c1', firstName: TELEFONO, lastName: null }])
    let escrito = ''
    const r: any = { once: jest.fn(), off: jest.fn(), setHeader: jest.fn(), end: jest.fn(), write: (s: string) => ((escrito += s), true) }
    await streamGiftCardBalancesCsv('v1', r, sinContacto)
    return escrito
  }

  it.each([
    ['ventas', ventas],
    ['bitácora', bitacora],
    ['saldos de tarjetas de regalo', () => tarjetas(true)],
  ])('%s: sin teléfono ni correo', async (_, archivo) => {
    const texto = await archivo()
    expect(texto).toBeTruthy()
    for (const dato of [TELEFONO, CORREO, '5599998888']) expect(texto).not.toContain(dato)
  })

  it('lo demás de la bitácora y de la tarjeta sí sale', async () => {
    expect(await bitacora()).toContain('corrección')
    expect(await tarjetas(true)).toContain('Cliente,Cliente,Luis')
  })

  it('apagado: los mismos archivos de siempre', async () => {
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    expect(await ventas()).toContain(TELEFONO)
    expect(await bitacora()).toContain(CORREO)
    expect(await tarjetas()).toContain(TELEFONO)
    expect(tienePermisoEnVenue).not.toHaveBeenCalled()
  })
})

describe('exporte de la bitácora sin «Ver costos y márgenes» (Codex código r6 #3)', () => {
  const bajar = async (veCostos: boolean) => {
    process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
    puede(veCostos)
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Sucursal Centro', timezone: 'America/Mexico_City' })
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    prismaMock.activityLog.count.mockResolvedValue(2)
    const fila = { createdAt: new Date(), entityId: 'x', staff: null }
    prismaMock.activityLog.findMany.mockResolvedValue([
      { ...fila, id: 'a1', action: 'CERRAR', entity: 'PurchaseOrder', data: { orderNumber: 'OC-1', totalAntes: 1160, totalDespues: 580 } },
      { ...fila, id: 'a2', action: 'DESCUENTO', entity: 'Order', data: { total: 95 } },
    ])
    const r = respuesta()
    await exportActivityLog(peticion({ query: { format: 'csv', columns: 'summary,dataJson' } }), r, jest.fn())
    delete process.env.COSTOS_SE_PUEDEN_OCULTAR
    return r.archivo as string
  }
  it('🔴 ni el detalle ni los datos traen lo que costó la compra; la venta se queda', async () => {
    const archivo = await bajar(false)
    expect(archivo).not.toMatch(/1160|580/)
    expect(archivo).toContain('OC-1')
    expect(archivo).toContain('95')
  })
  it('quien los ve baja lo mismo de siempre', async () => expect(await bajar(true)).toMatch(/1160[\s\S]*580/))
})
