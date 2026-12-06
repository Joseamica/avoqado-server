/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11, D-M12): `PUT /dashboard/venues/:venueId/tpv/:tpvId/caja` pide «Administrar cajas»
 * (`cash-registers:manage`), un permiso propio: «Editar turnos» (`shifts:update`) ya NO alcanza. Cadena REAL de la ruta con los
 * permisos de fábrica (sólo la base y el escritor van simulados). Molde: `cashMachine.dudas.permiso.test.ts`.
 */
const mockStaffVenueFindUnique = jest.fn()
const mockSetCaja = jest.fn()

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: { findFirst: async () => null, findUnique: (...a: unknown[]) => mockStaffVenueFindUnique(...a) },
    venue: { findUnique: async () => null },
    staffOrganization: { findUnique: async () => null, findFirst: async () => null },
    venueRolePermission: { findUnique: async () => null },
  },
}))
jest.mock('@/services/shared/setCajaDelAparato', () => ({ setCajaDelAparato: (...a: unknown[]) => mockSetCaja(...a) }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { StaffRole } from '@prisma/client'
import dashboardRouter from '@/routes/dashboard.routes'

const VENUE = 'cjld2cjxh0000qzrmn831i7rn'
const TPV = 'cjld2cjxh0000qzrmn831i7rt'
const BARRA = 'cjld2cjxh0000qzrmn831i7rb'
const RUTA = '/venues/:venueId/tpv/:tpvId/caja'

const cadena = () =>
  (dashboardRouter as any).stack
    .find((l: any) => l.route?.path === RUTA && l.route.methods.put)
    .route.stack.map((rl: any) => rl.handle) as any[]

async function correr(role: StaffRole, body: object, permissionSet: { permissions: string[] } | null = null) {
  mockStaffVenueFindUnique.mockResolvedValue({ role, active: true, permissionSetId: permissionSet ? 'cset' : null, permissionSet })
  const req: any = {
    method: 'PUT',
    originalUrl: `/api/v1/dashboard/venues/${VENUE}/tpv/${TPV}/caja`,
    params: { venueId: VENUE, tpvId: TPV },
    headers: {},
    body,
    query: {},
    authContext: { userId: 'u-sesion', venueId: VENUE, role },
  }
  const out: { status?: number; json?: any; error?: any } = {}
  const res: any = { set: () => res, status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
  for (const h of cadena().slice(1)) {
    let avanzo = false
    await h(req, res, (err?: unknown) => {
      if (err) out.error = err
      else avanzo = true
    })
    if (!avanzo) break
  }
  return out
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSetCaja.mockResolvedValue({
    caja: { tipo: 'EXTRA', id: BARRA },
    cajaNombre: 'Barra',
    efectiva: true,
    cambio: true,
    efectivoHoyEnLaAnterior: { cents: 45000, cajaNombre: 'Caja principal' },
  })
})

it('la ruta pide exactamente cash-registers:manage', () => {
  expect(
    cadena()
      .filter(x => typeof x.requiredPermission === 'string')
      .map(x => x.requiredPermission),
  ).toEqual(['cash-registers:manage'])
})

it('🔴 un CAJERO recibe 403 y no cambia nada', async () => {
  expect((await correr(StaffRole.CASHIER, { id: BARRA })).status).toBe(403)
  expect(mockSetCaja).not.toHaveBeenCalled()
})

it('🔴 un puesto propio que sólo tiene «Editar turnos» (shifts:update) recibe 403', async () => {
  expect((await correr(StaffRole.MANAGER, { id: BARRA }, { permissions: ['shifts:read', 'shifts:update'] })).status).toBe(403)
  expect(mockSetCaja).not.toHaveBeenCalled()
})

it('el GERENTE de fábrica la cambia por el escritor único y recibe el aviso de media jornada', async () => {
  const out = await correr(StaffRole.MANAGER, { id: BARRA })
  expect(out.error).toBeUndefined()
  expect(mockSetCaja).toHaveBeenCalledWith({
    venueId: VENUE,
    terminalId: TPV,
    destino: { id: BARRA },
    actor: { staffId: 'u-sesion', source: 'DASHBOARD' },
  })
  expect(out).toMatchObject({
    status: 200,
    json: {
      caja: { id: BARRA, nombre: 'Barra', ninguna: false, efectiva: true },
      cambio: true,
      efectivoHoyEnLaAnterior: { cents: 45000, cajaNombre: 'Caja principal' },
    },
  })
})

it('id null = principal; ninguna = «Ninguna»; «Ninguna» con caja es 400 en español', async () => {
  await correr(StaffRole.OWNER, { id: null })
  expect(mockSetCaja).toHaveBeenLastCalledWith(expect.objectContaining({ destino: 'PRINCIPAL' }))
  await correr(StaffRole.OWNER, { id: null, ninguna: true })
  expect(mockSetCaja).toHaveBeenLastCalledWith(expect.objectContaining({ destino: 'NINGUNA' }))
  mockSetCaja.mockClear()
  const out = await correr(StaffRole.OWNER, { id: BARRA, ninguna: true })
  expect(out.status ?? out.error?.statusCode).toBe(400)
  expect(out.error?.message ?? JSON.stringify(out.json)).toContain('«Ninguna» no lleva caja')
  expect(mockSetCaja).not.toHaveBeenCalled()
})
