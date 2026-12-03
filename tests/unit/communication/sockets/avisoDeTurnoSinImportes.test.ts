/**
 * El aviso en vivo de un turno (abrir / cerrar) NO lleva importes: sólo dice qué turno, de quién y cuándo.
 *
 * Antes iba con ventas, efectivo, propinas y diferencia de caja a TODOS los conectados del negocio: alguien sin «Ver turnos»
 * con la pantalla «Turnos» abierta veía «Turno cerrado · Ventas totales: $X». Las cifras se piden a la API, que sí revisa
 * el permiso (`shifts:read`).
 */
import { StaffRole } from '@prisma/client'
import { BroadcastingService } from '@/communication/sockets/services/broadcasting.service'
import { SocketEventType } from '@/communication/sockets/types'

const socket = (id: string) => ({ id, emit: jest.fn() })
type Conectado = ReturnType<typeof socket>

function servicio(delNegocio: Conectado[], porPuesto: Partial<Record<StaffRole, Conectado[]>> = {}) {
  const rooms = {
    getVenueSockets: () => delNegocio,
    getRoleSockets: (rol: StaffRole) => porPuesto[rol] ?? [],
    filterSocketsByOptions: (s: unknown[]) => s,
  }
  return new BroadcastingService({} as never, rooms as never)
}

const IMPORTES = {
  startingCash: 500,
  endingCash: 2300,
  cashDeclared: 2280,
  cashDifference: -20,
  totalSales: 4800,
  totalTips: 300,
  totalOrders: 37,
  totalCashPayments: 1800,
  totalCardPayments: 3000,
  totalVoucherPayments: 0,
  totalOtherPayments: 0,
  totalProductsSold: 90,
}

const cierre = {
  shiftId: 't1',
  staffId: 'cajera',
  staffName: 'Cajera Uno',
  status: 'CLOSED' as const,
  startTime: '2026-12-02T14:00:00.000Z',
  endTime: '2026-12-02T22:00:00.000Z',
  venueId: 'v1',
}

/** Lo que de verdad viaja por el socket: las llaves con valor (JSON no manda `undefined`). */
const llaves = (payload: Record<string, unknown>) =>
  Object.keys(payload)
    .filter(k => payload[k] !== undefined)
    .sort()

describe('aviso de turno · sin importes', () => {
  it('el cierre sale con turno, persona y horas, y sin ninguna cifra aunque quien lo llama se las pase', () => {
    const conectado = socket('s1')

    // Un llamador viejo, o uno que pase el turno entero, no debe poder colar cifras: ni sueltas ni dentro de `metadata`.
    const resultado = servicio([conectado]).broadcastShiftEvent('v1', 'closed', {
      ...cierre,
      ...IMPORTES,
      metadata: { totalSales: 4800 },
    } as never)

    // Síncrono, como siempre: al volver de la llamada el aviso ya salió.
    expect(resultado).toBeUndefined()
    expect(conectado.emit).toHaveBeenCalledTimes(1)
    const [evento, payload] = conectado.emit.mock.calls[0]
    expect(evento).toBe(SocketEventType.SHIFT_CLOSED)
    expect(payload).toMatchObject(cierre)
    expect(llaves(payload)).toEqual(
      ['correlationId', 'endTime', 'shiftId', 'staffId', 'staffName', 'startTime', 'status', 'timestamp', 'venueId'].sort(),
    )
    for (const cifra of Object.keys(IMPORTES)) expect(payload).not.toHaveProperty(cifra)
    expect(payload).not.toHaveProperty('metadata')
  })

  it('la apertura tampoco lleva el fondo inicial', () => {
    const conectado = socket('s1')

    servicio([conectado]).broadcastShiftEvent('v1', 'opened', {
      ...cierre,
      status: 'OPEN',
      endTime: undefined,
      startingCash: 500,
    } as never)

    const [evento, payload] = conectado.emit.mock.calls[0]
    expect(evento).toBe(SocketEventType.SHIFT_OPENED)
    expect(llaves(payload)).toEqual(
      ['correlationId', 'shiftId', 'staffId', 'staffName', 'startTime', 'status', 'timestamp', 'venueId'].sort(),
    )
  })

  it('cada conectado lo recibe UNA vez, aunque sea gerente o admin (ya está en la sala de su negocio)', () => {
    const gerente = socket('s-gerente')
    const admin = socket('s-admin')
    const mesero = socket('s-mesero')

    servicio([gerente, admin, mesero], { [StaffRole.MANAGER]: [gerente], [StaffRole.ADMIN]: [admin] }).broadcastShiftEvent(
      'v1',
      'closed',
      cierre,
    )

    for (const s of [gerente, admin, mesero]) expect(s.emit).toHaveBeenCalledTimes(1)
  })
})
