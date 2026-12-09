/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41), E20 (provisional, T8): cancelar un vale por área externo que ya consumió un
 * insumo regresa lo consumido en un lote nuevo; prendido ese lote nace con `centavos(costo con que salió × cantidad)` y su
 * movimiento lleva ese importe. Apagado, nada nuevo.
 */
import { AreaTicketInventoryReservationStatus, AreaTicketInventoryTarget, AreaTicketStatus, Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { cancelAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  createStockBatch: jest.fn(),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/utils/staff-venue.util', () => ({ validateStaffVenue: jest.fn().mockResolvedValue('staff-1') }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const VENUE = 'venue-1'
const TICKET = 'ticket-1'
const cancelar = () => cancelAreaTicket(VENUE, TICKET, { idempotencyKey: 'k-1', reason: 'Se equivocó', deviceUid: 'dev-1' } as any)
const datosDelLote = () => (createStockBatch as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
  prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true, recordWasteOnCancel: false } as any)
  prismaMock.terminal.findFirst.mockResolvedValue({ id: 'term-1' } as any)
  prismaMock.areaTicket.findFirst.mockResolvedValue({ id: TICKET, status: AreaTicketStatus.ISSUED, externalSettlement: null } as any)
  prismaMock.areaTicket.findUniqueOrThrow.mockResolvedValue({
    id: TICKET,
    code: 'V-1',
    lines: [],
    subtotal: D(0),
    discountAmount: D(0),
    taxAmount: D(0),
    total: D(0),
  } as any)
  prismaMock.areaTicket.update.mockResolvedValue({} as any)
  // Candado del vale y del insumo: el insumo cuesta 0.335 y la reserva no trae movimiento de salida (regresa al costo vigente).
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'rm-1', currentStock: D(10), unit: 'PIECE', costPerUnit: D('0.335') }])
  prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
    {
      id: 'res-1',
      status: AreaTicketInventoryReservationStatus.CONSUMED,
      inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
      inventoryId: 'rm-1',
      quantityBaseUnits: D(3),
      inventoryMovementId: null,
      reversalMovementId: null,
    },
  ] as any)
  prismaMock.areaTicketInventoryReservation.update.mockResolvedValue({} as any)
  prismaMock.rawMaterial.update.mockResolvedValue({} as any)
  prismaMock.rawMaterialMovement.create.mockResolvedValue({ id: 'mov-1' } as any)
  ;(createStockBatch as jest.Mock).mockResolvedValue({ id: 'lote-1', costPerUnit: D('0.335') })
})
afterEach(() => fijarInterruptorDeLotes(null))

it('apagado: el lote no recibe nada nuevo y el movimiento lleva el costImpact de hoy (0.335 × 3, sin redondear)', async () => {
  await cancelar()

  expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
  expect(datosDelLote().importe).toBeUndefined()
  expect(D(movimiento().costImpact).toString()).toBe('1.005')
})

it('prendido: importe = centavos(0.335 × 3) = $1.01, y el movimiento de la reversa lleva ese importe', async () => {
  fijarInterruptorDeLotes(new Date())

  await cancelar()

  expect(datosDelLote().prendido).toBe(true)
  expect(D(datosDelLote().importe).toString()).toBe('1.01')
  expect(D(movimiento().costImpact).toString()).toBe('1.01')
})
