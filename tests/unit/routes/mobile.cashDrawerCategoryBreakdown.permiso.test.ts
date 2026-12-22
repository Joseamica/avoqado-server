/**
 * «Ventas por categoría» del corte (hz:310453f8:D3): quién la pide y qué le llega. Corre la cadena REAL de la ruta con los permisos de
 * fábrica (sólo la base va simulada). El caso del cliente: la cajera que hace el corte NO tiene `reports:read`.
 */
const mockStaffVenueFindUnique = jest.fn()
const mockSesion = jest.fn()
const mockCobros = jest.fn()
const mockSql = jest.fn()

jest.mock('@/utils/prismaClient', () => {
  const db: Record<string, unknown> = {
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: { findFirst: async () => null, findUnique: (...a: unknown[]) => mockStaffVenueFindUnique(...a) },
    venue: { findUnique: async () => null },
    staffOrganization: { findUnique: async () => null, findFirst: async () => null },
    venueRolePermission: { findUnique: async () => null },
    cashDrawerSession: { findFirst: (...a: unknown[]) => mockSesion(...a) },
    cashDrawerEvent: { findMany: async () => [] },
    payment: { findMany: (...a: unknown[]) => mockCobros(...a) },
    $executeRaw: async () => 0,
    $executeRawUnsafe: async () => 0,
    $queryRaw: (...a: unknown[]) => mockSql(...a),
  }
  db.$transaction = async (fn: (tx: unknown) => unknown) => fn(db)
  return { __esModule: true, default: db }
})
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'

const RUTA = '/venues/:venueId/cash-drawer/category-breakdown'

/** Corre la cadena de la ruta después del token (el JWT ya está en `authContext`). */
async function pedir(role: StaffRole, query: Record<string, unknown> = { sesionId: 's1' }) {
  mockStaffVenueFindUnique.mockResolvedValue({ role, active: true, permissionSetId: null, permissionSet: null })
  const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === RUTA && l.route.methods.get)
  const pasos = capa.route.stack.map((rl: any) => rl.handle).slice(1) as any[]
  const req: any = {
    method: 'GET',
    originalUrl: '/api/v1/mobile/venues/v1/cash-drawer/category-breakdown',
    params: { venueId: 'v1' },
    query,
    headers: {},
    authContext: { userId: 'u1', venueId: 'v1', role },
  }
  const out: { status: number; json?: any; error?: any } = { status: 200 }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
  for (const paso of pasos) {
    let avanzo = false
    await paso(req, res, (err?: unknown) => {
      if (err) out.error = err
      else avanzo = true
    })
    if (!avanzo) break
  }
  return out
}

const sesion = (status: 'OPEN' | 'CLOSED') =>
  mockSesion.mockResolvedValue({
    id: 's1',
    status,
    cashRegisterId: null,
    openedAt: new Date(0),
    closedAt: status === 'OPEN' ? null : new Date(),
  })
const cobro = (amount: number, id = 'p1', type = 'REGULAR') => ({ id, orderId: 'o1', type, amount, createdAt: new Date() })

beforeEach(() => {
  jest.clearAllMocks()
  mockCobros.mockResolvedValue([cobro(100), cobro(-20, 'p2', 'REFUND')])
  mockSql.mockResolvedValue([])
})

describe('GET /cash-drawer/category-breakdown', () => {
  it('la cajera, sin «Ver reportes», recibe las categorías de su corte cerrado', async () => {
    sesion('CLOSED')
    const { status, json, error } = await pedir(StaffRole.CASHIER)
    expect(error).toBeUndefined()
    expect(status).toBe(200)
    expect(json).toEqual({
      success: true,
      data: {
        oculto: false,
        categorias: [
          { nombre: 'Ventas sin producto (importe libre)', unidades: null, total: 100 },
          { nombre: 'Devoluciones', unidades: null, total: -20 },
        ],
        total: 80,
      },
    })
  })

  it('con la caja abierta y conteo a ciegas no viaja ni se lee ningún importe', async () => {
    sesion('OPEN')
    expect((await pedir(StaffRole.CASHIER)).json).toEqual({ success: true, data: { oculto: true } })
    expect(mockCobros).not.toHaveBeenCalled()
    expect(mockSql).not.toHaveBeenCalled()
  })

  it('el gerente, que sí ve el esperado, las recibe con la caja abierta', async () => {
    sesion('OPEN')
    expect((await pedir(StaffRole.MANAGER)).json.data).toMatchObject({ oculto: false, total: 80 })
  })

  it('pide lo mismo que el desglose por forma de pago del corte, nunca «Ver reportes»', () => {
    const pide = (ruta: string) =>
      (mobileRouter as any).stack
        .find((l: any) => l.route?.path === ruta)
        .route.stack.map((rl: any) => rl.handle.requiredPermission)
        .filter(Boolean)
    expect(pide(RUTA)).toEqual(['payments:read'])
    expect(pide(RUTA)).toEqual(pide('/venues/:venueId/cash-drawer/tender-breakdown'))
  })

  it.each([[{}], [{ sesionId: '' }], [{ sesionId: ['a', 'b'] }]])('sin una caja clara (%j) contesta 400', async query => {
    expect((await pedir(StaffRole.MANAGER, query)).status).toBe(400)
  })

  it('una caja que no es de este negocio: 404 con código (sin él, la app lo leería como «SERVIDOR viejo»)', async () => {
    mockSesion.mockResolvedValue(null)
    expect((await pedir(StaffRole.MANAGER)).error).toMatchObject({ statusCode: 404, code: 'SESION_NO_EXISTE' })
  })

  it('más cobros que el tope: 409, nunca un total a medias', async () => {
    sesion('CLOSED')
    mockCobros.mockResolvedValue(Array.from({ length: 20_001 }, (_, i) => cobro(1, `p${i}`)))
    expect((await pedir(StaffRole.MANAGER)).error).toMatchObject({ statusCode: 409, code: 'CORTE_DEMASIADO_GRANDE' })
  })
})
