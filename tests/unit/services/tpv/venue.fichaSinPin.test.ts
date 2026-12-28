/**
 * 🔴 La ficha de la sucursal que pide la terminal (`GET /tpv/venues/:venueId`) no entrega el PIN de nadie (hz:b18b3ed3:D2).
 *
 * `pin` se queda en la respuesta, siempre en null: no se quitan campos de la API. El recorrido por HTTP contra base real vive en
 * `tests/integration/tpv/fichaSinPin.http.integration.test.ts`.
 */
import prisma from '@/utils/prismaClient'
import { getVenueById } from '@/services/tpv/venue.tpv.service'
import { getDeviceReceiptPayload } from '@/services/dashboard/receiptLayout/devicePayload.service'
import { NotFoundError } from '@/errors/AppError'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { venue: { findUnique: jest.fn() } } }))
jest.mock('@/services/dashboard/receiptLayout/devicePayload.service', () => ({ getDeviceReceiptPayload: jest.fn() }))

const findUnique = (prisma as unknown as { venue: { findUnique: jest.Mock } }).venue.findUnique
const ticket = jest.mocked(getDeviceReceiptPayload)

const persona = (id: string, role: string) => ({
  id,
  role,
  active: true,
  staff: { id: `staff-${id}`, firstName: role, lastName: 'Prueba', email: `${id}@staff.test`, employeeCode: null },
})
type Fila = ReturnType<typeof persona> & { pin: string | null }
const pedir = async () => (await getVenueById('venue-1')) as unknown as Record<string, unknown> & { staff: Fila[] }

beforeEach(() => {
  jest.clearAllMocks()
  ticket.mockResolvedValue({ receiptInfo: { legalName: 'Prueba SA' } } as never)
})

describe('getVenueById de la TPV — el PIN del personal no sale', () => {
  it('🔴 ni siquiera le pide el PIN a la base', async () => {
    findUnique.mockResolvedValue({ id: 'venue-1', staff: [] })

    await pedir()

    const { select, where } = findUnique.mock.calls[0][0].include.staff
    expect(select).not.toHaveProperty('pin')
    expect(select).toMatchObject({ id: true, role: true, active: true })
    expect(where).toEqual({ active: true })
  })

  it('🔴 `pin` sale en null para todos, aunque la fila lo trajera, y lo demás de cada persona viaja igual', async () => {
    const gente = [persona('sv-1', 'OWNER'), persona('sv-2', 'WAITER')]
    findUnique.mockResolvedValue({ id: 'venue-1', staff: gente.map(p => ({ ...p, pin: '9173640001' })) })

    const ficha = await pedir()

    expect(JSON.stringify(ficha)).not.toContain('9173640001')
    expect(ficha.staff).toEqual(gente.map(p => ({ ...p, pin: null })))
  })
})

describe('regresión: lo demás de la ficha', () => {
  it('conserva la sucursal, sus ajustes, su conexión y el encabezado del ticket', async () => {
    const venue = { id: 'venue-1', name: 'Sucursal', settings: { enableShifts: true }, posConnectionStatus: null }
    findUnique.mockResolvedValue({ ...venue, staff: [] })

    expect(await pedir()).toEqual({ ...venue, staff: [], receiptInfo: { legalName: 'Prueba SA' } })
  })

  it('si el ticket no se pudo armar, la ficha sale igual (y sin PIN)', async () => {
    ticket.mockRejectedValue(new Error('sin diseño'))
    findUnique.mockResolvedValue({ id: 'venue-1', staff: [{ ...persona('sv-1', 'OWNER'), pin: '9173640001' }] })

    expect((await pedir()).staff[0].pin).toBeNull()
  })

  it('una sucursal que no existe sigue dando 404', async () => {
    findUnique.mockResolvedValue(null)
    await expect(getVenueById('no-existe')).rejects.toBeInstanceOf(NotFoundError)
  })
})
