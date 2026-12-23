/**
 * hz:6ce9b604:D3 — el aviso en vivo de «Turno cerrado» dice quién CERRÓ el turno, no quién lo abrió.
 *
 * Con el aviso ligero el panel sólo pinta un nombre («Turno Cerrado · <nombre>»), así que ese nombre tiene que ser el de
 * quien hizo el cierre: CAJERA abre → GERENTE cierra con su sesión → al DUEÑO le sale el nombre del GERENTE. Antes salía
 * el de la cajera, porque el aviso buscaba el nombre con `staffId` (quien abrió) y no con `closedById`.
 *
 * Y si la lectura del nombre falla, el aviso sale igual, sin nombre: el cierre ya quedó guardado y el panel tiene que
 * recargar su lista (antes no salía para nadie).
 */

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn() },
}))
jest.mock('@/services/access/cashReconciliationAccess.service', () => ({
  isCashReconciliationEnabled: jest.fn(),
}))
jest.mock('@/services/dashboard/shift.dashboard.service', () => ({
  resolveShiftCashDrawer: jest.fn().mockResolvedValue(null),
}))

import type { Shift } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets'
import { broadcastClosedShift } from '@/services/tpv/shift.tpv.service'

const VENUE = 'venue-1'
const CAJERA = 'staff-cajera'
const GERENTE = 'staff-gerente'

const nombres: Record<string, { firstName: string; lastName: string }> = {
  [CAJERA]: { firstName: 'Cajera', lastName: 'Uno' },
  [GERENTE]: { firstName: 'Gerente', lastName: 'Dos' },
}

const turnoCerrado = (o: Partial<Shift> = {}): Shift =>
  ({
    id: 'turno-1',
    venueId: VENUE,
    staffId: CAJERA,
    closedById: GERENTE,
    status: 'CLOSED',
    startTime: new Date('2026-12-02T14:00:00.000Z'),
    endTime: new Date('2026-12-02T22:00:00.000Z'),
    ...o,
  }) as Shift

describe('aviso en vivo de turno cerrado · dice quién cerró', () => {
  const broadcastShiftEvent = jest.fn()
  const buscarPersona = prisma.staff.findUnique as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    ;(socketManager.getBroadcastingService as jest.Mock).mockReturnValue({ broadcastShiftEvent })
    buscarPersona.mockImplementation(async ({ where }: { where: { id: string } }) => nombres[where.id] ?? null)
  })

  const avisado = () => broadcastShiftEvent.mock.calls[0]?.[2]

  it('🔴 la cajera abre y el gerente cierra: el aviso lleva al GERENTE, no a la cajera', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado())

    expect(broadcastShiftEvent).toHaveBeenCalledTimes(1)
    expect(broadcastShiftEvent).toHaveBeenCalledWith(VENUE, 'closed', expect.any(Object))
    expect(avisado()).toMatchObject({ shiftId: 'turno-1', staffId: GERENTE, staffName: 'Gerente Dos', status: 'CLOSED' })
  })

  it('la misma persona abre y cierra: sale su nombre', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado({ closedById: CAJERA }))

    expect(avisado()).toMatchObject({ staffId: CAJERA, staffName: 'Cajera Uno' })
  })

  it('un cierre sin persona (closedById vacío): se cae a quien abrió, para que el aviso diga de qué turno es', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado({ closedById: null }))

    expect(avisado()).toMatchObject({ staffId: CAJERA, staffName: 'Cajera Uno' })
  })

  it('🔴 si falla la lectura del nombre, el aviso sale igual y sin nombre (el cierre ya quedó guardado)', async () => {
    buscarPersona.mockRejectedValue(new Error('la base no contestó'))

    await broadcastClosedShift(VENUE, turnoCerrado())

    expect(broadcastShiftEvent).toHaveBeenCalledTimes(1)
    expect(avisado()).toMatchObject({ shiftId: 'turno-1', staffName: '', status: 'CLOSED' })
  })

  it('si la persona ya no existe, sale sin nombre y nunca «Unknown»', async () => {
    buscarPersona.mockResolvedValue(null)

    await broadcastClosedShift(VENUE, turnoCerrado())

    expect(avisado().staffName).toBe('')
  })

  // La terminal guarda a quien tocó «Cerrar caja» y un cierre hecho sin red lo entrega la sesión de quien esté dentro
  // después. Si quien tocó es del negocio, ya quedó en `closedById` (hz:1d10e3f9:D2) y sale su nombre.
  it('🔴 cierre sin red: la cajera lo tocó, lo entregó la sesión del gerente y quedó a nombre de la cajera → sale la CAJERA', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado({ staffId: GERENTE, closedById: CAJERA }), CAJERA)

    expect(avisado()).toMatchObject({ staffId: CAJERA, staffName: 'Cajera Uno' })
  })

  // Si a lo declarado no se le pudo creer, en `closedById` quedó quien entregó: no coinciden y no se acredita a nadie.
  it('🔴 lo que dijo la terminal no se pudo comprobar (quedó la sesión del gerente) → sale sin nombre, de ninguno de los dos', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado({ staffId: CAJERA, closedById: GERENTE }), CAJERA)

    expect(broadcastShiftEvent).toHaveBeenCalledTimes(1)
    expect(avisado()).toMatchObject({ shiftId: 'turno-1', staffName: '', status: 'CLOSED' })
    expect(buscarPersona).not.toHaveBeenCalled()
  })

  it('la terminal declara a la misma persona de la sesión: sale su nombre', async () => {
    await broadcastClosedShift(VENUE, turnoCerrado(), GERENTE)

    expect(avisado()).toMatchObject({ staffId: GERENTE, staffName: 'Gerente Dos' })
  })
})
