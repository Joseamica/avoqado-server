import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  createPermissionOverride,
  CajaNoAbiertaParaCerrarError,
  CierreSinQuienLoPideError,
} from '@/services/mobile/permission-override.mobile.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staffVenue: { findFirst: jest.fn() },
    venueRolePermission: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn() },
    shift: { findFirst: jest.fn() },
    permissionOverride: { create: jest.fn() },
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

// Permisos 4d-3 (hz:a3cf9914:D28, «como Square»): la autorización de «Cerrar caja» vale al DARLA. Por eso, al darla, el SERVIDOR revisa
// que ESA caja sea de la sucursal y siga abierta, y que se sepa quién la pidió (la cajera que va a contar).
const VENUE = 'venue_1'
const CAJA = 'cmn3a6xr8000kn227eg8zeh50'
const LLAVE = `cierre-caja:${CAJA}:cmn3a6xr8000kn227eg8zeh51`
const gerente = {
  id: 'sv_gerente',
  role: StaffRole.MANAGER,
  permissionSetId: null,
  permissionSet: null,
  staff: { firstName: 'Luis', lastName: 'Ruiz' },
}
const shift = prisma.shift.findFirst as jest.Mock
const create = prisma.permissionOverride.create as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(gerente)
  ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
  create.mockImplementation(async ({ data }: any) => data)
})

const emitir = (operationKey: string, requestedById: string | null = 'sv_cajera') =>
  createPermissionOverride({ venueId: VENUE, pin: '1234', permission: 'tpv-shifts:close', requestedById, operationKey })

describe('«Cerrar caja» con el PIN de un gerente: se revisa la caja al dar el PIN', () => {
  it('caja abierta de la sucursal y cajera conocida → guarda la autorización con quién la pidió', async () => {
    shift.mockResolvedValue({ id: CAJA, status: 'OPEN' })
    await emitir(LLAVE)
    expect(shift.mock.calls[0][0].where).toMatchObject({ id: CAJA, venueId: VENUE })
    expect(create.mock.calls[0][0].data).toMatchObject({ operationKey: LLAVE, requestedById: 'sv_cajera', authorizedById: 'sv_gerente' })
  })

  it.each([
    ['cerrada', { id: CAJA, status: 'CLOSED' }],
    ['cerrándose', { id: CAJA, status: 'CLOSING' }],
    ['de otra sucursal o inexistente', null],
  ])('caja %s → «Esa caja ya no está abierta» y no se guarda nada', async (_, fila) => {
    shift.mockResolvedValue(fila)
    await expect(emitir(LLAVE)).rejects.toBeInstanceOf(CajaNoAbiertaParaCerrarError)
    expect(create).not.toHaveBeenCalled()
  })

  it('sin saber quién la pide → no se guarda (el cierre la buscará por esa persona)', async () => {
    shift.mockResolvedValue({ id: CAJA, status: 'OPEN' })
    await expect(emitir(LLAVE, null)).rejects.toBeInstanceOf(CierreSinQuienLoPideError)
    expect(create).not.toHaveBeenCalled()
  })

  it('las otras llaves no miran la caja (sin regresión)', async () => {
    await createPermissionOverride({ venueId: VENUE, pin: '1234', permission: 'cash-drawer:pay-out', operationKey: 'pay-out:loc-1:500' })
    expect(shift).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
  })
})
