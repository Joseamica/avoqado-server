/**
 * assignTable — no reutilizar un puntero que apunta a una cuenta CERRADA (R2-TABLE-01, auditoría Mesas 40).
 *
 * El hijo de una división nunca recibe `Table.currentOrderId`; al pagar el padre nadie re-apunta, así que la mesa queda
 * OCCUPIED con el puntero en el padre PAID/COMPLETED. `getTablesWithStatus` la pinta libre, pero `assignTable`
 * reutilizaba ese puntero sin mirar su estado: devolvía el padre pagado con `isNewOrder:false` y la ronda siguiente se
 * rechazaba («Cannot add items to a paid order»).
 *
 * Regla: el puntero se reutiliza sólo si esa cuenta sigue abierta; si no, la cuenta viva más antigua de la mesa (y el
 * puntero pasa a ella); si no queda ninguna, se abre una visita nueva.
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))
// El reabasto de fichas corre aparte (su propia transacción); aquí sólo importa que se pida tras abrir en una ficha.
jest.mock('@/services/tpv/fichas.service', () => ({
  ...jest.requireActual('@/services/tpv/fichas.service'),
  asegurarFichasLibres: jest.fn().mockResolvedValue({ creadas: 0, libres: 10 }),
}))

import { assignTable, cuentaAparteParaRondaTardia } from '@/services/tpv/table.tpv.service'
import { asegurarFichasLibres } from '@/services/tpv/fichas.service'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'venue-1'
const TABLE = 'mesa-1'
let capturedOrders: Array<Record<string, any>> = []
let capturedTable: Record<string, any>
const PARENT = { id: 'padre-pagado', orderNumber: 'ORD-PADRE', status: 'COMPLETED', paymentStatus: 'PAID', items: [] }

function mesaOcupadaCon(currentOrder: Record<string, unknown>) {
  capturedOrders = [{ ...currentOrder, tableId: TABLE, createdAt: new Date(0) }]
  capturedTable = {
    id: TABLE,
    number: '4',
    status: 'OCCUPIED',
    currentOrderId: currentOrder.id,
    currentOrder,
  }
  prismaMock.table.findFirst.mockResolvedValue(capturedTable as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  capturedOrders = []
  capturedTable = { id: TABLE, number: '4', status: 'AVAILABLE', currentOrderId: null }
  prismaMock.table.findMany.mockImplementation(async () => [capturedTable] as any)
  prismaMock.order.findMany.mockImplementation(
    async (args: any) =>
      capturedOrders.filter(row =>
        args.where.id?.in ? args.where.id.in.includes(row.id) : !args.where.status.notIn.includes(row.status),
      ) as any,
  )
  prismaMock.$queryRaw.mockImplementation(async (query: any, ...values: any[]) => {
    const sql = Array.isArray(query) ? query.join('?') : query.sql
    if (sql.includes('pg_advisory_xact_lock') && values[0] === 7_310_115) return []
    if (sql.includes('FROM "Venue"') && sql.includes('FOR KEY SHARE')) return [{ id: VENUE }]
    if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')) return values[1].map((id: string) => ({ id }))
    if (sql.includes('FROM "Table"') && sql.includes('FOR NO KEY UPDATE')) return [{ id: TABLE }]
    throw new Error(`Unexpected raw statement: ${sql}`)
  })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', staff: { firstName: 'A', lastName: 'B' } } as any)
  prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)
  prismaMock.order.findFirst.mockResolvedValue(null)
  prismaMock.order.create.mockResolvedValue({ id: 'cuenta-nueva', orderNumber: 'ORD-NUEVA', items: [] } as any)
  prismaMock.table.update.mockResolvedValue({ id: TABLE } as any)
  prismaMock.shift.findFirst.mockResolvedValue(null)
})

describe('assignTable — puntero a una cuenta cerrada (R2-TABLE-01)', () => {
  it('puntero al padre pagado y queda un hijo vivo → devuelve el hijo, re-apunta la mesa y NO crea cuenta', async () => {
    mesaOcupadaCon(PARENT)
    const hijo = { id: 'hijo-vivo', orderNumber: 'ORD-HIJO', status: 'PENDING', paymentStatus: 'PENDING', items: [] }
    capturedOrders.push({ ...hijo, tableId: TABLE, createdAt: new Date(1) })
    prismaMock.order.findFirst.mockResolvedValue(hijo as any)

    const result = await assignTable(VENUE, TABLE, 'staff-1', 2)

    expect(result).toEqual({ order: hijo, isNewOrder: false })
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'hijo-vivo',
          venueId: VENUE,
          tableId: TABLE,
          status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
          paymentStatus: { not: 'PAID' },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    )
    expect(prismaMock.table.update).toHaveBeenCalledWith({ where: { id: TABLE }, data: { currentOrderId: 'hijo-vivo' } })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('puntero al padre pagado y no queda ninguna cuenta viva → abre una visita nueva', async () => {
    mesaOcupadaCon(PARENT)

    const result = await assignTable(VENUE, TABLE, 'staff-1', 2)

    expect(result.isNewOrder).toBe(true)
    expect(result.order.id).toBe('cuenta-nueva')
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: TABLE },
      data: { status: 'OCCUPIED', currentOrderId: 'cuenta-nueva' },
    })
  })

  it('puntero a una cuenta CANCELADA → mismo trato que una pagada', async () => {
    mesaOcupadaCon({ ...PARENT, id: 'cancelada', status: 'CANCELLED', paymentStatus: 'PENDING' })

    const result = await assignTable(VENUE, TABLE, 'staff-1', 2)

    expect(result.isNewOrder).toBe(true)
    expect(result.order.id).toBe('cuenta-nueva')
    expect(prismaMock.order.count).not.toHaveBeenCalled() // El puntero histórico no es un objetivo de edición.
  })

  it('regresión: puntero a una cuenta ABIERTA → la reutiliza sin buscar otra ni crear', async () => {
    const abierta = { id: 'abierta', orderNumber: 'ORD-ABIERTA', status: 'PENDING', paymentStatus: 'PENDING', items: [] }
    mesaOcupadaCon(abierta)

    const result = await assignTable(VENUE, TABLE, 'staff-1', 2)

    expect(result).toEqual({ order: abierta, isNewOrder: false })
    expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.table.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('regresión: mesa libre → abre una visita nueva como siempre', async () => {
    prismaMock.table.findFirst.mockResolvedValue({
      id: TABLE,
      number: '4',
      status: 'AVAILABLE',
      currentOrderId: null,
      currentOrder: null,
    } as any)

    const result = await assignTable(VENUE, TABLE, 'staff-1', 2)

    expect(result.isNewOrder).toBe(true)
    expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith({
      action: 'TABLE_OPENED',
      entity: 'Table',
      entityId: TABLE,
      staffId: 'staff-1',
      venueId: VENUE,
      data: { orderId: 'cuenta-nueva', covers: 2 },
    })
  })

  it('no audita una apertura que no pudo confirmar el puntero de la mesa', async () => {
    mesaOcupadaCon(PARENT)
    prismaMock.table.update.mockRejectedValueOnce(new Error('fault at pointer'))
    await expect(assignTable(VENUE, TABLE, 'staff-1', 2)).rejects.toThrow('fault at pointer')
    expect(logAction).not.toHaveBeenCalled()
  })
})

describe('assignTable — cuenta con nombre en una ficha de barra', () => {
  const VIVA = {
    id: 'viva',
    orderNumber: 'ORD-VIVA',
    status: 'PENDING',
    paymentStatus: 'PENDING',
    servedById: 'staff-2',
    createdAt: new Date(0),
    items: [],
  }
  function fichaOcupada(isTabSlot = true) {
    capturedOrders = [{ ...VIVA, tableId: TABLE }]
    capturedTable = {
      id: TABLE,
      number: 'Barra 1',
      status: 'OCCUPIED',
      isTabSlot,
      currentOrderId: VIVA.id,
      currentOrder: VIVA,
      updatedAt: new Date(0),
    }
    prismaMock.table.findFirst.mockResolvedValue(capturedTable as any)
  }
  function fichaLibre(isTabSlot = true) {
    capturedTable = {
      id: TABLE,
      number: 'Barra 1',
      status: 'AVAILABLE',
      isTabSlot,
      currentOrderId: null,
      currentOrder: null,
      updatedAt: new Date(0),
    }
    prismaMock.table.findFirst.mockResolvedValue(capturedTable as any)
  }

  it('ficha libre con nombre → la cuenta nace con ese nombre, ocupa la ficha y pide el reabasto', async () => {
    fichaLibre()
    const result = await assignTable(VENUE, TABLE, 'staff-1', 1, null, undefined, undefined, undefined, undefined, undefined, 'Juan')
    expect(result.isNewOrder).toBe(true)
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ customerName: 'Juan' }) }),
    )
    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: TABLE },
      data: { status: 'OCCUPIED', currentOrderId: 'cuenta-nueva' },
    })
    expect(asegurarFichasLibres).toHaveBeenCalledWith(VENUE)
  })

  it('un reabasto que falla no tumba la apertura', async () => {
    fichaLibre()
    ;(asegurarFichasLibres as jest.Mock).mockRejectedValueOnce(new Error('reabasto caído'))
    await expect(assignTable(VENUE, TABLE, 'staff-1', 1)).resolves.toMatchObject({ isNewOrder: true })
  })

  it('mesa del plano libre → sin reabasto y sin nombre (como hoy)', async () => {
    fichaLibre(false)
    await assignTable(VENUE, TABLE, 'staff-1', 1)
    expect(asegurarFichasLibres).not.toHaveBeenCalled()
    expect(prismaMock.order.create.mock.calls[0][0].data).not.toHaveProperty('customerName')
  })

  it('replay con la hora del aparato en una ficha ocupada → NUNCA adopta: nace junto a la otra (nota de D51)', async () => {
    fichaOcupada()
    const dentro = jest.fn()
    const result = await assignTable(VENUE, TABLE, 'staff-1', 1, undefined, dentro, undefined, new Date(), undefined, undefined, 'Ana')
    expect(result).toMatchObject({ isNewOrder: true, order: { id: 'cuenta-nueva' } })
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ customerName: 'Ana' }) }),
    )
    expect(dentro).toHaveBeenCalledWith(expect.anything(), { orderId: 'cuenta-nueva', isNewOrder: true, otrasCuentas: ['viva'] })
    // La otra cuenta sigue en la ficha y la ficha sigue apuntando a ella.
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  // Codex apps viejas #2 (29-nov): un POS viejo o la TPV que ve la ficha libre (sin refrescar) adoptaba la cuenta de OTRO cliente.
  // Su «Ver cuenta» de una mesa ocupada no pasa por aquí (usa primaryCheck), así que cobrar la cuenta de Ana sigue igual.
  it('ruta /open (POS viejo, TPV) en una ficha ocupada → 403 TAB_SLOT_TAKEN (las apps viejas leen el texto): no adopta la cuenta ajena ni crea otra', async () => {
    fichaOcupada()
    await expect(assignTable(VENUE, TABLE, 'staff-1', 1, null)).rejects.toMatchObject({ statusCode: 403, code: 'TAB_SLOT_TAKEN', message: 'Ese lugar de barra ya lo ocupa otra cuenta. Actualiza y elige otro.' })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('ruta /open en una ficha cuya única cuenta ya se pagó → abre una nueva (no es «ocupada»)', async () => {
    fichaOcupada()
    capturedOrders = [{ ...VIVA, tableId: TABLE, paymentStatus: 'PAID' }]
    capturedTable.currentOrder = { ...VIVA, paymentStatus: 'PAID' }
    const result = await assignTable(VENUE, TABLE, 'staff-1', 1, null)
    expect(result).toMatchObject({ isNewOrder: true })
  })

  it('ruta /open en una mesa del plano ocupada → adopta como hoy', async () => {
    fichaOcupada(false)
    const result = await assignTable(VENUE, TABLE, 'staff-1', 1, null)
    expect(result).toEqual({ order: VIVA, isNewOrder: false })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('mesa del plano ocupada, replay con la hora y la mesa quieta → adopta como hoy', async () => {
    fichaOcupada(false)
    const result = await assignTable(VENUE, TABLE, 'staff-1', 1, undefined, jest.fn(), undefined, new Date())
    expect(result).toEqual({ order: VIVA, isNewOrder: false })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })
})

describe('cuentaAparteParaRondaTardia — el nombre de la ficha viaja a la cuenta aparte', () => {
  function rondaTardiaEn(isTabSlot: boolean) {
    prismaMock.table.findFirst.mockResolvedValue({ id: TABLE, number: 'Barra 1', status: 'AVAILABLE', isTabSlot } as any)
    prismaMock.serviceCharge.findMany.mockResolvedValue([])
    prismaMock.order.findFirst.mockImplementation((async (args: any) =>
      args.where.rondaTardiaDeId
        ? null
        : args.where.id === 'pagada'
          ? { customerName: 'Juan', cobrosPorServicioQuitados: [] }
          : null) as any)
    prismaMock.order.create.mockResolvedValue({ id: 'aparte', orderNumber: 'ORD-APARTE', version: 1 } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'A', lastName: 'B' } as any)
  }
  const pedir = () =>
    cuentaAparteParaRondaTardia({
      venueId: VENUE,
      tableId: TABLE,
      staffId: 'staff-1',
      covers: 1,
      cuentaPedida: 'pagada',
      aparato: 'aparato-1',
      dentroDeLaTx: jest.fn(),
    })

  it('en una ficha, la cuenta aparte lleva el nombre de la cuenta de origen', async () => {
    rondaTardiaEn(true)
    await expect(pedir()).resolves.toMatchObject({ orderId: 'aparte', isNewOrder: true })
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ customerName: 'Juan' }) }),
    )
  })

  it('en una mesa del plano, como hoy: sin nombre', async () => {
    rondaTardiaEn(false)
    await pedir()
    expect(prismaMock.order.create.mock.calls[0][0].data).not.toHaveProperty('customerName')
  })
})
