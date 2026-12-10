/**
 * Quién recibió la mercancía.
 *
 * El flujo que la pantalla usa de verdad recibe RENGLÓN POR RENGLÓN y después llama a
 * recalcular para cerrar la orden. En producción hay una orden recibida sin responsable.
 *
 * Desde Codex r5 #9 (hz:b269897f:D1) el sello lo pone SÓLO una operación que metió mercancía en esa
 * llamada (el PUT del renglón, el POST, «Recibir todo», la tablet): quien llama le pasa `sello`.
 * «Recalcular» no mete nada y nunca sella: antes ponía su nombre en una orden histórica sin nombre.
 */

import { PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { recalculatePurchaseOrderStatus, updatePurchaseOrderStatusBasedOnItems } from '@/services/dashboard/purchaseOrder.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    purchaseOrder: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const mockedPrisma = prisma as unknown as {
  purchaseOrder: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock }
  $queryRaw: jest.Mock
  $executeRaw: jest.Mock
  $transaction: jest.Mock
}

const VENUE = 'venue-1'
const PO = 'po-1'
const STAFF = 'staff-almacen'

// El estado sale de las CANTIDADES (hz:b269897f:D1): cada renglón lleva lo ordenado y lo recibido.
const renglon = (receiveStatus: PurchaseOrderItemStatus, recibido: number, ordenado = 5) => ({
  receiveStatus,
  quantityOrdered: new Decimal(ordenado),
  quantityReceived: new Decimal(recibido),
})
const llego = () => renglon(PurchaseOrderItemStatus.RECEIVED, 5)

function orden(over: Partial<any> = {}) {
  return {
    id: PO,
    venueId: VENUE,
    status: PurchaseOrderStatus.CONFIRMED,
    receivedBy: null,
    receivedDate: null,
    items: [llego(), llego()],
    ...over,
  }
}

const datosEscritos = () => mockedPrisma.purchaseOrder.update.mock.calls[0]?.[0]?.data

beforeEach(() => {
  jest.clearAllMocks()
  mockedPrisma.purchaseOrder.findFirst.mockResolvedValue({ id: PO, venueId: VENUE })
  mockedPrisma.purchaseOrder.update.mockResolvedValue({})
  mockedPrisma.$queryRaw.mockResolvedValue([])
  // La transacción usa los mismos dobles: estas pruebas miran QUÉ se escribe; la de abajo, que se escribe con la orden bloqueada.
  mockedPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) =>
    cb({ purchaseOrder: mockedPrisma.purchaseOrder, $queryRaw: mockedPrisma.$queryRaw, $executeRaw: mockedPrisma.$executeRaw }),
  )
})

describe('el recálculo manual corre con la orden bloqueada (Codex r4 #2, hz:a66e7173:D1)', () => {
  it('🔴 bloquea la orden ANTES de leer sus renglones, y lee y escribe dentro de esa transacción', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden())

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1)
    expect(mockedPrisma.$queryRaw.mock.calls[0][0].strings.join('?')).toMatch(/FROM "PurchaseOrder"[\s\S]*FOR UPDATE/)
    // La primera lectura (fuera) sólo comprueba que la orden es del negocio; la que decide el estado es la segunda, ya con el candado.
    const lecturas = mockedPrisma.purchaseOrder.findUnique.mock.invocationCallOrder
    expect(lecturas).toHaveLength(2)
    expect(mockedPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(lecturas[1])
    expect(mockedPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeGreaterThan(lecturas[0])
  })
})

describe('el estado por cantidades y el sello «Recibió»', () => {
  const tx = () => ({ purchaseOrder: mockedPrisma.purchaseOrder }) as any

  it('🔴 «Recalcular» cierra la orden RECIBIDA pero nunca la sella: no metió mercancía (Codex r5 #9)', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden())

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(datosEscritos()).toEqual({ status: PurchaseOrderStatus.RECEIVED, updatedAt: expect.any(Date) })
  })

  it('🔴 la entrega que metió mercancía sí sella, también en una recepción PARCIAL', async () => {
    // Recibir la mitad ya metió mercancía al almacén: alguien la recibió.
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden({ items: [llego(), renglon(PurchaseOrderItemStatus.PENDING, 0)] }))

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: false })

    expect(datosEscritos()).toMatchObject({ status: PurchaseOrderStatus.PARTIAL, receivedBy: STAFF })
    expect(datosEscritos().receivedDate).toBeInstanceOf(Date)
  })

  it('🔴 un renglón «Recibido» con mercancía pendiente deja la orden PARCIAL aunque el otro esté «Dañado» (hz:b269897f:D1)', async () => {
    // Antes contaba estados: «Recibido» + «Dañado» = todo procesado ⇒ RECIBIDA con 6 kg sin llegar, y ya no se podía recibir el resto.
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ items: [renglon(PurchaseOrderItemStatus.RECEIVED, 4, 10), renglon(PurchaseOrderItemStatus.DAMAGED, 0)] }),
    )

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(datosEscritos()).toMatchObject({ status: PurchaseOrderStatus.PARTIAL })
  })

  it('🔴 un renglón pendiente de 0.000 no cuenta como recibido: «Recalcular» no cierra ni sella la orden (Codex r1 #8)', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden({ items: [renglon(PurchaseOrderItemStatus.PENDING, 0, 0)] }))

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(mockedPrisma.purchaseOrder.update).not.toHaveBeenCalled()
  })

  it('🔴 quien sólo marcó «No se tramitará» no queda como quien recibió: la orden pasa a «Parcial» sin sello (Codex r2 #4)', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ items: [renglon(PurchaseOrderItemStatus.NOT_PROCESSED, 0), renglon(PurchaseOrderItemStatus.PENDING, 0)] }),
    )

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(datosEscritos()).toMatchObject({ status: PurchaseOrderStatus.PARTIAL })
    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })

  it('NO pisa a quien recibió primero', async () => {
    // Quien cierra una recepción parcial días después no borra al que recibió la
    // primera parte: la primera recepción es la que cuenta.
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ status: PurchaseOrderStatus.PARTIAL, receivedBy: 'staff-que-recibio-primero', receivedDate: new Date('2026-08-01') }),
    )

    await recalculatePurchaseOrderStatus(VENUE, PO, 'staff-que-cerro')

    expect(datosEscritos()).not.toHaveProperty('receivedBy')
    expect(datosEscritos()).toMatchObject({ status: PurchaseOrderStatus.RECEIVED })
  })

  it('sin actor no inventa uno', async () => {
    // Rutas que todavía no propagan el actor no deben estampar basura.
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden())

    await updatePurchaseOrderStatusBasedOnItems(PO, undefined, tx(), { yaHabiaMercancia: false })

    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })

  it('no sella nada si la orden se CANCELA (nada entró al almacén)', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({
        items: [renglon(PurchaseOrderItemStatus.DAMAGED, 0), renglon(PurchaseOrderItemStatus.NOT_PROCESSED, 0)],
      }),
    )

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: false })

    expect(datosEscritos()).toMatchObject({ status: PurchaseOrderStatus.CANCELLED })
    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })

  it('no escribe nada si no hay cambio de estado ni sello que poner', async () => {
    // Evita un UPDATE por cada recálculo idempotente.
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ status: PurchaseOrderStatus.RECEIVED, receivedBy: 'ya-estaba', receivedDate: new Date() }),
    )

    await recalculatePurchaseOrderStatus(VENUE, PO, STAFF)

    expect(mockedPrisma.purchaseOrder.update).not.toHaveBeenCalled()
  })
})

// hz:b269897f:D1 (r4 #10): el sello lo pone la PRIMERA entrega con mercancía. Quien llama dice si ya había mercancía antes de
// escribir (lo leyó con la orden bloqueada); si no había, la entrega de ahora reemplaza un sello que no respaldaba nada.
describe('el sello «Recibió» lo pone la primera entrega con mercancía', () => {
  const tx = () => ({ purchaseOrder: mockedPrisma.purchaseOrder }) as any
  const viejo = new Date('2026-08-01T12:00:00.000Z')

  it('🔴 si antes no había entrado nada, la entrega con mercancía reemplaza el sello que hubiera', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden({ receivedBy: 'staff-sin-mercancia', receivedDate: viejo }))

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: false })

    expect(datosEscritos()).toMatchObject({ receivedBy: STAFF })
    expect(datosEscritos().receivedDate).toBeInstanceOf(Date)
    expect(datosEscritos().receivedDate.getTime()).not.toBe(viejo.getTime())
  })

  it('si ya había mercancía, no toca el sello de quien recibió primero', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ status: PurchaseOrderStatus.PARTIAL, receivedBy: 'staff-que-recibio-primero', receivedDate: viejo }),
    )

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: true })

    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })

  it('si ya había mercancía y la orden no tenía sello, la entrega lo llena', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden({ status: PurchaseOrderStatus.PARTIAL, receivedDate: viejo }))

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: true })

    expect(datosEscritos()).toMatchObject({ receivedBy: STAFF, receivedDate: viejo })
  })

  it('🔴 sin `sello` (quien llama no metió mercancía, «Recalcular») no sella una orden histórica sin nombre (Codex r5 #9)', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(orden({ status: PurchaseOrderStatus.PARTIAL }))

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx())

    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })

  it('si no entra mercancía, no sella aunque antes no hubiera', async () => {
    mockedPrisma.purchaseOrder.findUnique.mockResolvedValue(
      orden({ items: [renglon(PurchaseOrderItemStatus.DAMAGED, 0), renglon(PurchaseOrderItemStatus.PENDING, 0)] }),
    )

    await updatePurchaseOrderStatusBasedOnItems(PO, STAFF, tx(), { yaHabiaMercancia: false })

    expect(datosEscritos()).not.toHaveProperty('receivedBy')
  })
})
