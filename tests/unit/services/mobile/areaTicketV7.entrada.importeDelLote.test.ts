/**
 * «Lotes con importe», F1 (hz:77bc0e80:D41), E20: cancelar un vale por área externo que ya consumió un insumo regresa lo consumido
 * en un lote nuevo. Prendido (T8a) el regreso vale lo que se llevaron sus salidas (Σ `costImpact`, a centavos; R1 ya no cuadra con
 * «cantidad × costo del lote», así que sólo se revisan cantidades y unidades) y su movimiento lleva ese importe; sin salidas de
 * fiar, `centavos(costo vigente × cantidad)`. El interruptor se lee UNA vez por cancelación. Apagado, como hoy.
 */
import { AreaTicketInventoryReservationStatus, AreaTicketInventoryTarget, AreaTicketStatus, Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { cancelAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import * as importeDelLote from '@/services/inventory/importeDelLote'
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

describe('con las salidas de la reserva (dos lotes: 1 kg por $33.33 de un lote de 3 kg por $100 y 0.5 kg por $40)', () => {
  /** La consulta de lo que salió: la reserva de 1.5 kg salió completa y en la misma unidad. */
  const salidas = (noCuadran: number) => ({
    cantidad: D('1.5'),
    cantidadConCosto: D('1.5'),
    // Apagado: Σ cantidad × costo del lote (1 × 33.33333333 + 0.5 × 80). Prendido: Σ −costImpact (33.33 + 40).
    costo: D('73.33333333'),
    salio: D('73.33'),
    noCuadran,
  })

  beforeEach(() => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      {
        id: 'res-1',
        status: AreaTicketInventoryReservationStatus.CONSUMED,
        inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
        inventoryId: 'rm-1',
        quantityBaseUnits: D('1.5'),
        inventoryMovementId: 'mov-salida-1',
        reversalMovementId: null,
      },
    ] as any)
    ;(createStockBatch as jest.Mock).mockResolvedValue({ id: 'lote-1', costPerUnit: D('48.88888889') })
  })

  it('prendido: el regreso vale lo que se llevaron sus salidas ($73.33) aunque R1 ya no cuadre con cantidad × costo del lote', async () => {
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ id: TICKET }] as any) // candado del vale
      .mockResolvedValueOnce([{ id: 'rm-1', currentStock: D(10), unit: 'KILOGRAM', costPerUnit: D(20) }] as any)
      .mockResolvedValueOnce([salidas(0)] as any)

    await cancelar()

    // Prendido la consulta ya no compara el costImpact contra el costo del lote (con R1 se lleva centavos, no cantidad × costo).
    const consulta = JSON.stringify(prismaMock.$queryRaw.mock.calls[2])
    expect(consulta).not.toContain('0.0001')
    expect(consulta).toContain('salio')
    expect(D(datosDelLote().importe).toString()).toBe('73.33')
    expect(D(movimiento().costImpact).toString()).toBe('73.33')
  })

  it('apagado: la consulta de hoy (compara contra el costo del lote) y el lote al costo con que salió, sin importe', async () => {
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ id: TICKET }] as any)
      .mockResolvedValueOnce([{ id: 'rm-1', currentStock: D(10), unit: 'KILOGRAM', costPerUnit: D(20) }] as any)
      .mockResolvedValueOnce([salidas(0)] as any)

    await cancelar()

    const consulta = JSON.stringify(prismaMock.$queryRaw.mock.calls[2])
    expect(consulta).toContain('0.0001')
    expect(consulta).not.toContain('salio')
    expect(datosDelLote().importe).toBeUndefined()
    expect(D(datosDelLote().costPerUnit).toString()).toBe('48.88888889')
    expect(D(movimiento().costImpact).toString()).toBe('73.333333335')
  })

  it('prendido, salidas que no cuadran (unidad): regresa a centavos(vigente × cantidad) = $30', async () => {
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ id: TICKET }] as any)
      .mockResolvedValueOnce([{ id: 'rm-1', currentStock: D(10), unit: 'KILOGRAM', costPerUnit: D(20) }] as any)
      .mockResolvedValueOnce([salidas(1)] as any)

    await cancelar()

    expect(D(datosDelLote().importe).toString()).toBe('30')
    expect(D(movimiento().costImpact).toString()).toBe('30')
  })
})

it('el interruptor se lee UNA vez por cancelación, también con varias reservas', async () => {
  fijarInterruptorDeLotes(new Date())
  prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue(
    ['res-1', 'res-2'].map(id => ({
      id,
      status: AreaTicketInventoryReservationStatus.CONSUMED,
      inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
      inventoryId: 'rm-1',
      quantityBaseUnits: D(3),
      inventoryMovementId: null,
      reversalMovementId: null,
    })) as any,
  )
  const lecturas = jest.spyOn(importeDelLote, 'interruptorDeLotes')
  // En `finally`: si una aserción falla, el espía no se queda puesto para las pruebas que siguen.
  try {
    await cancelar()

    expect(lecturas).toHaveBeenCalledTimes(1)
    expect((createStockBatch as jest.Mock).mock.calls.map(c => c[2].prendido)).toEqual([true, true])
  } finally {
    lecturas.mockRestore()
  }
})
