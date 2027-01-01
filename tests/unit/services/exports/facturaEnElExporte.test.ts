/** hz:eebc2dd4:D1: «Factura del cliente» sale sólo a quien puede ver facturas. A los demás se les quita la columna: vacía diría «sin factura». */
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn(async () => true) }))
jest.mock('@/middlewares/puedeVerFacturas', () => ({ puedeVerFacturas: jest.fn() }))
jest.mock('@/services/exports/exportRun.service', () => ({ exportRunService: { pedir: jest.fn() } }))
jest.mock('@/jobs/export-runner.job', () => ({ exportRunnerJob: { despertar: jest.fn() } }))
jest.mock('@/services/privateStorage.service', () => ({ signPrivateAttachmentUrl: jest.fn(async () => 'https://firmada') }))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(async () => false), esSuperadminReal: jest.fn() }))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  resolveRequestVenueId: (req: any) => req.params.venueId,
  resolveUserRoleForVenue: jest.fn(async () => ({ role: 'ADMIN' })),
}))

import { descargarExporte, pedirExporte } from '@/controllers/dashboard/exports.dashboard.controller'
import { exportOrdersData } from '@/controllers/dashboard/order.dashboard.controller'
import { puedeVerFacturas } from '@/middlewares/puedeVerFacturas'
import { exportRunService } from '@/services/exports/exportRun.service'
import { prismaMock } from '@tests/__helpers__/setup'

const venta = {
  id: 'o1',
  createdAt: new Date('2026-12-01T18:00:00Z'),
  orderNumber: 'ORD-1',
  type: 'DINE_IN',
  status: 'COMPLETED',
  orderCustomers: [],
  venue: { type: 'RESTAURANT' },
  cfdis: [{ id: 'f', serie: 'F', folio: '12', uuid: 'u', status: 'STAMPED', cancelStatus: null, replacesCfdiId: null }],
}
const puede = (si: boolean) => (puedeVerFacturas as jest.Mock).mockResolvedValue(si)
const respuesta = () => {
  const r: any = { statusCode: 200, setHeader: jest.fn(), send: jest.fn((b: Buffer) => (r.archivo = b.toString())) }
  r.status = jest.fn((c: number) => ((r.statusCode = c), r))
  r.json = jest.fn((b: any) => ((r.body = b), r))
  return r
}
const peticion = (o: object) =>
  ({ params: { venueId: 'v1', kind: 'ordenes', runId: 'run1' }, query: {}, authContext: { userId: 's1' }, ...o }) as any
const pedir = async (columns?: string[]) => {
  ;(exportRunService.pedir as jest.Mock).mockResolvedValue({ tipo: 'encolado', runId: 'run1', formato: 'csv' })
  const next = jest.fn()
  await pedirExporte(peticion({ body: { format: 'csv', columns, filters: {} } }), respuesta(), next)
  return { columnas: (exportRunService.pedir as jest.Mock).mock.calls[0]?.[0].columnas, error: next.mock.calls[0]?.[0] }
}
const bajarViejo = async (columns?: string) => {
  const r = respuesta()
  await exportOrdersData(peticion({ query: { format: 'csv', columns } }), r, jest.fn())
  return r.archivo as string
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.order.findMany.mockResolvedValue([venta])
  prismaMock.order.count.mockResolvedValue(1)
})

it('quien ve facturas la recibe por los dos caminos', async () => {
  puede(true)
  expect((await pedir(['orderNumber', 'factura'])).columnas).toEqual(['orderNumber', 'factura'])
  const archivo = await bajarViejo('orderNumber,factura')
  expect(archivo).toContain('Factura del cliente')
  expect(archivo).toContain('F-12')
})

it('🔴 quien no las ve recibe el archivo sin esa columna, nunca vacía', async () => {
  puede(false)
  expect((await pedir(['orderNumber', 'factura'])).columnas).toEqual(['orderNumber'])
  const archivo = await bajarViejo('orderNumber,factura')
  expect(archivo).not.toContain('Factura')
  expect(archivo).toContain('ORD-1')
  ;(exportRunService.pedir as jest.Mock).mockClear()
  expect((await pedir(['factura'])).error).toMatchObject({ code: 'FACTURAS_OCULTAS' })
})

it('sin elegir columnas, el archivo de siempre y sin preguntar por el permiso', async () => {
  expect((await pedir()).columnas).not.toContain('factura')
  expect(await bajarViejo()).not.toContain('Factura')
  expect(puedeVerFacturas).not.toHaveBeenCalled()
})

it('🔴 un archivo que ya la trae no lo baja quien dejó de verlas', async () => {
  const bajar = async (columns: string[]) => {
    const run = { id: 'run1', venueId: 'v1', kind: 'ordenes', status: 'READY', filePath: 'x.csv', fileName: 'x.csv', params: {} }
    prismaMock.exportRun.findFirst.mockResolvedValue({ ...run, columns, expiresAt: new Date(Date.now() + 3600_000) })
    const r = respuesta()
    const next = jest.fn()
    await descargarExporte(peticion({}), r, next)
    return next.mock.calls[0]?.[0]?.code ?? r.body?.success
  }
  puede(false)
  expect(await bajar(['orderNumber', 'factura'])).toBe('FACTURAS_OCULTAS')
  expect(await bajar(['orderNumber'])).toBe(true)
  puede(true)
  expect(await bajar(['orderNumber', 'factura'])).toBe(true)
})
