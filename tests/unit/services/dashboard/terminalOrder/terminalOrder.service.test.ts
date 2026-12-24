// Mock the Prisma client before importing the service under test.
jest.mock('../../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    terminalOrder: {
      count: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    terminal: {
      findFirst: jest.fn(),
      createMany: jest.fn(),
    },
    venue: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ slug: 'test-venue' }),
      findUnique: jest.fn().mockResolvedValue({ slug: 'test-venue', kycStatus: 'VERIFIED' }),
    },
    moneyAnomaly: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

const sendShippedMock = jest.fn()
const sendOnItsWayMock = jest.fn()
const sendPaymentConfirmedMock = jest.fn()
const sendSerialAssignmentRequestMock = jest.fn()
const sendSpeiInstructionsMock = jest.fn()
const sendSpeiProofForSalesMock = jest.fn()
const sendSpeiRejectedMock = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendTerminalOrderTerminalsShipped: sendShippedMock,
    sendTerminalOrderOnItsWay: sendOnItsWayMock,
    sendTerminalOrderPaymentConfirmed: sendPaymentConfirmedMock,
    sendTerminalOrderSerialAssignmentRequest: sendSerialAssignmentRequestMock,
    sendTerminalOrderSpeiInstructions: sendSpeiInstructionsMock,
    sendTerminalOrderSpeiProofForSales: sendSpeiProofForSalesMock,
    sendTerminalOrderSpeiRejected: sendSpeiRejectedMock,
  },
}))

const uploadFileMock = jest.fn()
// Lo que decide si puede salir tiene su propia prueba: `puedeSalir.test.ts`.
jest.mock('@/services/dashboard/terminalOrder/puedeSalir', () => ({
  porQueNoSale: jest.fn(async () => null),
  faltanDocumentos: jest.fn(async () => false),
  cerrarCasoDelPedido: jest.fn(async () => ({ count: 0 })),
}))
jest.mock('@/services/storage.service', () => ({
  uploadFileToStorage: (...args: any[]) => uploadFileMock(...args),
  buildStoragePath: (path: string) => `dev/${path}`,
}))

const logActionMock = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => logActionMock(...a) }))

beforeAll(() => {
  process.env.TERMINAL_ORDER_TOKEN_SECRET = 'test-secret-32chars-min-required-x'
})

import prisma from '../../../../../src/utils/prismaClient'
import {
  createOrder,
  calculateTotals,
  assignSerials,
  markShipped,
  markDelivered,
  corregirGuia,
  uploadSpeiProof,
  approveSpei,
  rejectSpei,
} from '../../../../../src/services/dashboard/terminalOrder/terminalOrder.service'

describe('calculateTotals', () => {
  it('computes subtotal + 16% IVA for a single item', () => {
    const totals = calculateTotals([{ catalogKey: 'PAX_A910S', quantity: 1 }])
    expect(totals).toEqual({
      subtotalCents: 400_000,
      taxCents: 64_000,
      totalCents: 464_000,
      currency: 'MXN',
    })
  })

  it('computes totals for multi-model carts', () => {
    const totals = calculateTotals([
      { catalogKey: 'PAX_A910S', quantity: 2 },
      { catalogKey: 'NEXGO_N62', quantity: 1 },
    ])
    expect(totals.subtotalCents).toBe(980_000)
    expect(totals.taxCents).toBe(156_800)
    expect(totals.totalCents).toBe(1_136_800)
  })

  it('throws if an item references an unknown catalogKey', () => {
    expect(() => calculateTotals([{ catalogKey: 'FAKE_MODEL', quantity: 1 }])).toThrow(/catálogo desconocido/)
  })

  it('throws if quantity < 1', () => {
    expect(() => calculateTotals([{ catalogKey: 'PAX_A910S', quantity: 0 }])).toThrow(/cantidad/i)
  })

  it('throws if items array is empty', () => {
    expect(() => calculateTotals([])).toThrow(/al menos un producto/i)
  })
})

describe('createOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.terminalOrder.count as jest.Mock).mockResolvedValue(0)
  })

  it('persists an order with computed totals and snapshot items', async () => {
    ;(prisma.terminalOrder.create as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
    })

    await createOrder({
      venueId: 'venue_1',
      createdById: 'staff_1',
      items: [{ catalogKey: 'PAX_A910S', quantity: 1 }],
      contactName: 'Test',
      contactEmail: 'test@example.com',
      contactPhone: '+52 55 1234 5678',
      shippingAddress: 'Av X 1',
      shippingCity: 'CDMX',
      shippingState: 'CDMX',
      shippingZip: '01000',
      paymentMethod: 'CARD_STRIPE',
    })

    const createCall = (prisma.terminalOrder.create as jest.Mock).mock.calls[0][0]
    expect(createCall.data.orderNumber).toBe('AVO-0001')
    expect(createCall.data.subtotalCents).toBe(400_000)
    expect(createCall.data.totalCents).toBe(464_000)
    expect(createCall.data.paymentStatus).toBe('AWAITING_PAYMENT')
    const itemsCreate = createCall.data.items.create
    expect(itemsCreate[0]).toMatchObject({
      brand: 'PAX',
      model: 'A910S',
      productName: 'PAX A910S',
      quantity: 1,
      unitPriceCents: 400_000,
      namePrefix: 'PAX A910S',
    })
  })

  it('initial paymentStatus is AWAITING_PROOF for SPEI orders', async () => {
    ;(prisma.terminalOrder.create as jest.Mock).mockResolvedValue({ id: 'x', orderNumber: 'AVO-0001' })

    await createOrder({
      venueId: 'v',
      createdById: 's',
      items: [{ catalogKey: 'PAX_A910S', quantity: 1 }],
      contactName: 'a',
      contactEmail: 'a@a.com',
      contactPhone: '1',
      shippingAddress: 'a',
      shippingCity: 'a',
      shippingState: 'a',
      shippingZip: '1',
      paymentMethod: 'SPEI',
    })

    const call = (prisma.terminalOrder.create as jest.Mock).mock.calls[0][0]
    expect(call.data.paymentStatus).toBe('AWAITING_PROOF')
  })
})

const orderWithItemsPaid = {
  id: 'ord_paid',
  orderNumber: 'AVO-0007',
  venueId: 'venue_1',
  paymentStatus: 'PAID',
  fulfillmentStatus: 'AWAITING_SERIALS',
  items: [{ id: 'oi_1', brand: 'PAX', model: 'A910S', productName: 'PAX A910S', quantity: 2, namePrefix: 'PAX A910S' }],
}

describe('assignSerials', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
      return fn({
        terminal: {
          findFirst: jest.fn().mockResolvedValue(null),
          createMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
        terminalOrder: {
          update: jest.fn().mockResolvedValue({
            ...orderWithItemsPaid,
            fulfillmentStatus: 'SERIALS_ASSIGNED',
            terminals: [],
          }),
        },
      })
    })
  })

  it('rejects if order is not paymentStatus=PAID', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      ...orderWithItemsPaid,
      paymentStatus: 'AWAITING_PAYMENT',
    })
    await expect(
      assignSerials({
        orderId: 'ord_paid',
        assignedBy: 'sales@avoqado.io',
        items: [
          {
            orderItemId: 'oi_1',
            units: [
              { name: 'A1', serial: 'S1' },
              { name: 'A2', serial: 'S2' },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/no está pagado/i)
  })

  it('rejects if order fulfillmentStatus is already SERIALS_ASSIGNED', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      ...orderWithItemsPaid,
      fulfillmentStatus: 'SERIALS_ASSIGNED',
      terminals: [{ serialNumber: 'S1', name: 'A1', brand: 'PAX', model: 'A910S' }],
    })
    await expect(assignSerials({ orderId: 'ord_paid', assignedBy: 's@a.io', items: [] })).rejects.toThrow(/ya está asignado/i)
  })

  it('rejects if units count per item does not match quantity', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(orderWithItemsPaid)
    await expect(
      assignSerials({
        orderId: 'ord_paid',
        assignedBy: 's@a.io',
        items: [{ orderItemId: 'oi_1', units: [{ name: 'A1', serial: 'S1' }] }],
      }),
    ).rejects.toThrow(/se esperaban 2 unidades/i)
  })

  it('rejects if a serial is empty', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(orderWithItemsPaid)
    await expect(
      assignSerials({
        orderId: 'ord_paid',
        assignedBy: 's@a.io',
        items: [
          {
            orderItemId: 'oi_1',
            units: [
              { name: 'A1', serial: '' },
              { name: 'A2', serial: 'S2' },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/número de serie es obligatorio/i)
  })

  it('fires the shipped email after creating terminals', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(orderWithItemsPaid)
    // The $transaction mock should return an order with terminals — adjust the existing mock to include terminals
    ;(prisma as any).$transaction = jest.fn(async (_fn: any) => {
      return {
        ...orderWithItemsPaid,
        fulfillmentStatus: 'SERIALS_ASSIGNED',
        items: orderWithItemsPaid.items,
        terminals: [
          { id: 't1', name: 'PAX 1', serialNumber: 'S-1', activationCode: 'AAA111', brand: 'PAX', model: 'A910S' },
          { id: 't2', name: 'PAX 2', serialNumber: 'S-2', activationCode: 'BBB222', brand: 'PAX', model: 'A910S' },
        ],
      }
    })

    await assignSerials({
      orderId: 'ord_paid',
      assignedBy: 'sales@avoqado.io',
      items: [
        {
          orderItemId: 'oi_1',
          units: [
            { name: 'PAX 1', serial: 'S-1' },
            { name: 'PAX 2', serial: 'S-2' },
          ],
        },
      ],
    })

    expect(sendShippedMock).toHaveBeenCalledTimes(1)
    const callArgs = sendShippedMock.mock.calls[0][0]
    expect(callArgs.terminals).toHaveLength(2)
    expect(logActionMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'PEDIDO_TERMINAL_SERIES_ASIGNADAS' }))
  })
})

describe('markShipped', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects if order is not SERIALS_ASSIGNED', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'o',
      fulfillmentStatus: 'AWAITING_SERIALS',
    })
    await expect(markShipped({ orderId: 'o', trackingNumber: 'T1', carrier: 'DHL' })).rejects.toThrow(/series asignadas/i)
  })

  it('updates fulfillmentStatus + tracking when valid', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'o',
      paymentStatus: 'PAID',
      fulfillmentStatus: 'SERIALS_ASSIGNED',
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'o', venueId: 'v1', orderNumber: 'TPV-1' })
    ;(prisma as any).$transaction = jest.fn(async (fn: any) => fn(prisma))
    await markShipped({ orderId: 'o', trackingNumber: 'T1', carrier: 'DHL', staffId: 'ana' })
    expect(prisma.terminalOrder.update).toHaveBeenCalledWith({
      where: { id: 'o', paymentStatus: 'PAID', fulfillmentStatus: 'SERIALS_ASSIGNED' },
      data: {
        fulfillmentStatus: 'SHIPPED',
        trackingNumber: 'T1',
        carrier: 'DHL',
        shippedAt: expect.any(Date),
      },
    })
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'ana',
        action: 'PEDIDO_TERMINAL_ENVIADO',
        entityId: 'o',
        data: { orderNumber: 'TPV-1', carrier: 'DHL', trackingNumber: 'T1' },
      }),
    )
  })

  // hz:7ec64f51:D8 — el dueño recibe la guía, y quien lo marca sabe si el correo salió.
  describe('correo «Tu pedido va en camino»', () => {
    const enviado = { id: 'o', venueId: 'v1', orderNumber: 'TPV-1', fulfillmentStatus: 'SHIPPED', trackingNumber: 'T1', carrier: 'DHL' }
    const marcar = () => markShipped({ orderId: 'o', trackingNumber: 'T1', carrier: 'DHL' })

    beforeEach(() => {
      ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
        id: 'o',
        venueId: 'v1',
        paymentStatus: 'PAID',
        fulfillmentStatus: 'SERIALS_ASSIGNED',
      })
      ;(prisma.terminalOrder.update as jest.Mock).mockReset().mockResolvedValue(enviado)
      ;(prisma as any).$transaction = jest.fn(async (fn: any) => fn(prisma))
      sendOnItsWayMock.mockReset().mockResolvedValue(true)
    })
    afterEach(() => jest.useRealTimers())

    it('sale después de guardar, con la guía y la liga a su pedido', async () => {
      await expect(marcar()).resolves.toEqual({ ...enviado, clienteAvisado: true })
      expect(sendOnItsWayMock).toHaveBeenCalledTimes(1)
      expect(sendOnItsWayMock).toHaveBeenCalledWith({
        order: enviado,
        orderDetailUrl: expect.stringMatching(/\/venues\/test-venue\/tpv\/orders\/o$/),
      })
      expect((prisma.terminalOrder.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        sendOnItsWayMock.mock.invocationCallOrder[0],
      )
    })

    it('si el correo no salió (`false`, sin lanzar), queda enviado y lo dice', async () => {
      sendOnItsWayMock.mockResolvedValue(false)
      await expect(marcar()).resolves.toEqual({ ...enviado, clienteAvisado: false })
    })

    it('si el correo truena, queda enviado y lo dice', async () => {
      sendOnItsWayMock.mockRejectedValue(new Error('sin red'))
      await expect(marcar()).resolves.toEqual({ ...enviado, clienteAvisado: false })
    })

    it('si no contesta en 10 s, queda enviado y lo dice', async () => {
      jest.useFakeTimers()
      sendOnItsWayMock.mockReturnValue(new Promise(() => undefined))
      const resultado = marcar()
      await jest.advanceTimersByTimeAsync(10_000)
      await expect(resultado).resolves.toEqual({ ...enviado, clienteAvisado: false })
    })

    it('dos personas lo marcan a la vez: sale un solo correo', async () => {
      ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValueOnce(enviado).mockRejectedValueOnce({ code: 'P2025' })
      const [a, b] = await Promise.allSettled([marcar(), marcar()])
      expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected'])
      expect(sendOnItsWayMock).toHaveBeenCalledTimes(1)
    })
  })
})

// hz:7ec64f51:D15 — la guía mal tecleada se corrige y el cliente recibe la buena.
describe('corregirGuia', () => {
  const enviado = { id: 'o', venueId: 'v1', orderNumber: 'TPV-1', fulfillmentStatus: 'SHIPPED', trackingNumber: 'MALA', carrier: 'DHL' }
  const corregido = { ...enviado, trackingNumber: 'BUENA', carrier: 'Estafeta' }
  const corregir = (extra = {}) => corregirGuia({ orderId: 'o', trackingNumber: ' BUENA ', carrier: 'Estafeta', staffId: 'ana', ...extra })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(enviado)
    ;(prisma.terminalOrder.update as jest.Mock).mockReset().mockResolvedValue(corregido)
    sendOnItsWayMock.mockReset().mockResolvedValue(true)
  })

  it('cambia paquetería y guía, avisa al cliente que ésta es la correcta y deja la anterior en la bitácora', async () => {
    await expect(corregir()).resolves.toEqual({ ...corregido, clienteAvisado: true })
    expect(prisma.terminalOrder.update).toHaveBeenCalledWith({
      where: { id: 'o', fulfillmentStatus: 'SHIPPED', trackingNumber: 'MALA', carrier: 'DHL' },
      data: { trackingNumber: 'BUENA', carrier: 'Estafeta' },
    })
    expect(sendOnItsWayMock).toHaveBeenCalledWith(expect.objectContaining({ order: corregido, corrige: true }))
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'ana',
        venueId: 'v1',
        action: 'PEDIDO_TERMINAL_GUIA_CORREGIDA',
        entityId: 'o',
        data: {
          orderNumber: 'TPV-1',
          antes: { carrier: 'DHL', trackingNumber: 'MALA' },
          despues: { carrier: 'Estafeta', trackingNumber: 'BUENA' },
        },
      }),
    )
  })

  it.each(['AWAITING_SERIALS', 'SERIALS_ASSIGNED', 'DELIVERED', 'CANCELLED'])(
    'con el pedido en %s no hay guía que corregir',
    async estado => {
      ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({ ...enviado, fulfillmentStatus: estado })
      await expect(corregir()).rejects.toThrow(/en camino/)
      expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
    },
  )

  it('la misma guía otra vez (se perdió la respuesta) no manda otro correo ni otro asiento', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(corregido)
    await expect(corregir()).resolves.toEqual(corregido)
    expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
    expect(sendOnItsWayMock).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('si dos la corrigen en el mismo instante, sólo queda una y la otra lo sabe', async () => {
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue({ code: 'P2025' })
    await expect(corregir()).rejects.toThrow(/cambió mientras/)
    expect(sendOnItsWayMock).not.toHaveBeenCalled()
  })

  it('si el correo no salió, la guía queda corregida y lo dice', async () => {
    sendOnItsWayMock.mockResolvedValue(false)
    await expect(corregir()).resolves.toEqual({ ...corregido, clienteAvisado: false })
  })

  it('en blanco no se guarda', async () => {
    await expect(corregir({ trackingNumber: '   ' })).rejects.toThrow(/guía/)
    expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
  })
})

describe('markDelivered', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects if not SHIPPED', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      fulfillmentStatus: 'AWAITING_SERIALS',
    })
    await expect(markDelivered({ orderId: 'o' })).rejects.toThrow(/debe enviarse/i)
  })

  it('updates fulfillmentStatus + deliveredAt', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'o',
      fulfillmentStatus: 'SHIPPED',
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'o' })
    await markDelivered({ orderId: 'o' })
    const call = (prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]
    expect(call.data.fulfillmentStatus).toBe('DELIVERED')
    expect(call.data.deliveredAt).toBeInstanceOf(Date)
  })
})

describe('uploadSpeiProof', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    uploadFileMock.mockResolvedValue('https://firebase-storage.test/url?token=abc')
  })

  it('rejects non-SPEI orders', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'v',
      paymentMethod: 'CARD_STRIPE',
      paymentStatus: 'AWAITING_PAYMENT',
    })
    await expect(
      uploadSpeiProof({
        orderId: 'ord_1',
        venueId: 'v',
        file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'r.pdf', size: 100 },
      }),
    ).rejects.toThrow(/no es por SPEI/i)
  })

  it('rejects already-PAID orders', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'v',
      paymentMethod: 'SPEI',
      paymentStatus: 'PAID',
    })
    await expect(
      uploadSpeiProof({
        orderId: 'ord_1',
        venueId: 'v',
        file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'r.pdf', size: 100 },
      }),
    ).rejects.toThrow(/ya está pagado/i)
  })

  it('rejects oversize files (>10MB)', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'v',
      paymentMethod: 'SPEI',
      paymentStatus: 'AWAITING_PROOF',
    })
    await expect(
      uploadSpeiProof({
        orderId: 'ord_1',
        venueId: 'v',
        file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'huge.pdf', size: 11 * 1024 * 1024 },
      }),
    ).rejects.toThrow(/too large|10/i)
  })

  it('rejects unsupported mimetypes', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'v',
      paymentMethod: 'SPEI',
      paymentStatus: 'AWAITING_PROOF',
    })
    await expect(
      uploadSpeiProof({
        orderId: 'ord_1',
        venueId: 'v',
        file: { buffer: Buffer.from('x'), mimetype: 'application/zip', originalname: 'r.zip', size: 100 },
      }),
    ).rejects.toThrow(/tipo de archivo/i)
  })

  it('uploads to Firebase + updates order to PROOF_UPLOADED + generates approval token', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'v',
      paymentMethod: 'SPEI',
      paymentStatus: 'AWAITING_PROOF',
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      paymentStatus: 'PROOF_UPLOADED',
    })

    await uploadSpeiProof({
      orderId: 'ord_1',
      venueId: 'v',
      file: { buffer: Buffer.from('hello'), mimetype: 'application/pdf', originalname: 'r.pdf', size: 100 },
    })

    expect(uploadFileMock).toHaveBeenCalledTimes(1)
    const updateCall = (prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]
    expect(updateCall.data.paymentStatus).toBe('PROOF_UPLOADED')
    expect(updateCall.data.speiProofUrl).toBe('https://firebase-storage.test/url?token=abc')
    expect(updateCall.data.speiProofMimeType).toBe('application/pdf')
    expect(updateCall.data.speiProofUploadedAt).toBeInstanceOf(Date)
    expect(updateCall.data.speiApprovalToken).toBeTruthy()
    expect(updateCall.data.speiTokenExpiresAt).toBeInstanceOf(Date)
  })
  it('treats an order of another venue as not found (no upload, no write)', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      venueId: 'otro-venue',
      paymentMethod: 'SPEI',
      paymentStatus: 'AWAITING_PROOF',
    })
    await expect(
      uploadSpeiProof({
        orderId: 'ord_1',
        venueId: 'v',
        file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'r.pdf', size: 100 },
      }),
    ).rejects.toThrow(/pedido no encontrado/i)
    expect(uploadFileMock).not.toHaveBeenCalled()
    expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
  })
})

describe('approveSpei', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects if order is not PROOF_UPLOADED', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'AWAITING_PROOF',
      items: [],
    })
    await expect(approveSpei({ orderId: 'ord_1', approvedBy: 'sales@avoqado.io', token: 'T1' })).rejects.toThrow(/comprobante por revisar/i)
  })

  it('marks PAID + AWAITING_SERIALS and clears approval token (single-use)', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T1',
      items: [],
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'PAID',
      fulfillmentStatus: 'AWAITING_SERIALS',
      items: [],
    })

    await approveSpei({ orderId: 'ord_1', approvedBy: 'sales@avoqado.io', token: 'T1' })

    const call = (prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]
    expect(call.data.paymentStatus).toBe('PAID')
    expect(call.data.fulfillmentStatus).toBe('AWAITING_SERIALS')
    expect(call.data.speiApprovedAt).toBeInstanceOf(Date)
    expect(call.data.speiApprovedBy).toBe('sales@avoqado.io')
    expect(call.data.speiApprovalToken).toBeNull()
  })

  // 🔴 D1 (1-nov, Codex r1 P1): rechazar borra la llave y una nueva subida firma otra, pero aprobar sólo verificaba la
  // firma. Una llave vieja (filtrada al comprador antes del arreglo) aprobaba el comprobante NUEVO sin que ventas lo viera.
  it('una liga que ya no es la vigente (rechazo → nueva subida) no aprueba', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T2',
      items: [],
    })
    await expect(approveSpei({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })).rejects.toThrow(/vigente/i)
    expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
  })

  // D1 (Codex r2 P1): la llave se revisaba en una lectura y se escribía sólo por id. Una aprobación con T1 demorada
  // escribía DESPUÉS de un rechazo y una nueva subida (T2). La escritura misma exige estado y llave.
  it('la escritura exige la llave vigente: si cambió entre leer y escribir, no aprueba', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock)
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T1', items: [] })
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T2', items: [] })
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }))
    await expect(approveSpei({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })).rejects.toThrow(/vigente/i)
    expect((prisma.terminalOrder.update as jest.Mock).mock.calls[0][0].where).toEqual({
      id: 'ord_1',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T1',
    })
  })

  it('dos clics casi juntos: el segundo choca con «ya avanzó» (inofensivo), no aprueba dos veces', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock)
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T1', items: [] })
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PAID', speiApprovalToken: null, items: [] })
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }))
    await expect(approveSpei({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })).rejects.toThrow(
      /comprobante por revisar \(estado actual: PAID\)/,
    )
  })
})

describe('rejectSpei', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects if order is not PROOF_UPLOADED', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PAID' })
    await expect(rejectSpei({ orderId: 'ord_1', reason: 'falso', rejectedBy: 'sales@avoqado.io', token: 'T1' })).rejects.toThrow(
      /comprobante por revisar/i,
    )
  })

  it('marks REJECTED + persists reason + clears approval token', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      orderNumber: 'AVO-0001',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T1',
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'REJECTED',
    })
    await rejectSpei({
      orderId: 'ord_1',
      reason: 'El monto no coincide',
      rejectedBy: 'sales@avoqado.io',
      token: 'T1',
    })
    const call = (prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]
    expect(call.data.paymentStatus).toBe('REJECTED')
    expect(call.data.speiRejectionReason).toBe('El monto no coincide')
    expect(call.data.speiApprovalToken).toBeNull()
  })

  it('una liga que ya no es la vigente no rechaza', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T2',
    })
    await expect(rejectSpei({ orderId: 'ord_1', reason: 'x', rejectedBy: 'magic-link', token: 'T1' })).rejects.toThrow(/vigente/i)
    expect(prisma.terminalOrder.update).not.toHaveBeenCalled()
  })

  it('la escritura del rechazo exige la llave vigente', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock)
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T1' })
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T2' })
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }))
    await expect(rejectSpei({ orderId: 'ord_1', reason: 'x', rejectedBy: 'magic-link', token: 'T1' })).rejects.toThrow(/vigente/i)
    expect((prisma.terminalOrder.update as jest.Mock).mock.calls[0][0].where).toEqual({
      id: 'ord_1',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T1',
    })
  })

  // Codex C r6 #2 (NO-BLOQUEA): el rechazo de un comprobante CON_DEPOSITO deja su asiento; LIGA queda como en develop.
  const porRevisar = (aprobacionSpei: 'LIGA' | 'CON_DEPOSITO') => ({
    id: 'ord_1',
    orderNumber: 'AVO-0001',
    venueId: 'v',
    paymentStatus: 'PROOF_UPLOADED',
    speiApprovalToken: 'T1',
    aprobacionSpei,
  })
  const rechazar = () => rejectSpei({ orderId: 'ord_1', reason: 'El monto no coincide', rejectedBy: 'magic-link', token: 'T1' })

  it('(Codex C r6 #2) CON_DEPOSITO: después de escribir el rechazo, PEDIDO_TERMINAL_COMPROBANTE_RECHAZADO con el folio, el motivo y que llegó por la liga (sin persona: la liga no la identifica)', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(porRevisar('CON_DEPOSITO'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', venueId: 'v', paymentStatus: 'REJECTED', items: [] })

    await rechazar()

    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: null,
      venueId: 'v',
      action: 'PEDIDO_TERMINAL_COMPROBANTE_RECHAZADO',
      entity: 'TerminalOrder',
      entityId: 'ord_1',
      data: { orderNumber: 'AVO-0001', motivo: 'El monto no coincide', via: 'liga' },
    })
    expect((prisma.terminalOrder.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(logActionMock.mock.invocationCallOrder[0])
  })

  it('(Codex C r6 #2) LIGA: la misma consulta (más la forma), la misma escritura de develop y ningún asiento nuevo', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(porRevisar('LIGA'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', venueId: 'v', paymentStatus: 'REJECTED', items: [] })

    await rechazar()

    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledTimes(1)
    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledWith({ where: { id: 'ord_1' }, omit: { aprobacionSpei: false } })
    expect((prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]).toEqual({
      where: { id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiApprovalToken: 'T1' },
      data: {
        paymentStatus: 'REJECTED',
        speiRejectionReason: 'El monto no coincide',
        speiApprovedBy: 'magic-link',
        speiApprovalToken: null,
        speiTokenExpiresAt: null,
      },
      include: { items: true },
    })
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('(Codex C r6 #2) CON_DEPOSITO: un rechazo que no casó (la liga ya no es la vigente, antes o al escribir) no deja asiento', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({ ...porRevisar('CON_DEPOSITO'), speiApprovalToken: 'T2' })
    await expect(rechazar()).rejects.toThrow(/vigente/i)
    ;(prisma.terminalOrder.findUnique as jest.Mock)
      .mockResolvedValueOnce(porRevisar('CON_DEPOSITO'))
      .mockResolvedValueOnce({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED' })
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }))
    await expect(rechazar()).rejects.toThrow(/vigente/i)
    expect(logActionMock).not.toHaveBeenCalled()
  })
})

/**
 * Planes libres C2 (r7 #6, r17 #2, r19 #1, Astra 4): la subida lee la forma del pedido en la consulta que ya hacía; un pedido LIGA
 * (todo pedido de antes del estreno) escribe como B; uno CON_DEPOSITO tiene escritura condicionada. Los dos guardan un archivo por subida
 * (hz:7ec64f51:D13): con el mismo nombre, el navegador y el correo podían enseñar hasta una hora el comprobante ya rechazado.
 */
describe('uploadSpeiProof · familia A (hoy no cambia) y CON_DEPOSITO', () => {
  const archivo = { buffer: Buffer.from('hola'), mimetype: 'application/pdf', originalname: 'r.pdf', size: 100 }
  const pedido = (aprobacionSpei: 'LIGA' | 'CON_DEPOSITO', paymentStatus = 'AWAITING_PROOF') => ({
    id: 'ord_1',
    orderNumber: 'AVO-0001',
    venueId: 'v',
    paymentMethod: 'SPEI',
    paymentStatus,
    aprobacionSpei,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    uploadFileMock.mockResolvedValue('https://firebase-storage.test/url?token=abc')
  })

  it('LIGA: la misma consulta (más la forma), archivo propio proof-<cuid>.<ext> y update where { id } sin rechazo nuevo', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('LIGA', 'REJECTED'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', items: [] })

    await uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo })

    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledTimes(1)
    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledWith({ where: { id: 'ord_1' }, omit: { aprobacionSpei: false } })
    expect(uploadFileMock).toHaveBeenCalledWith(
      archivo.buffer,
      expect.stringMatching(/^dev\/venues\/v\/tpv-orders\/ord_1\/proof-c[a-z0-9]{24}\.pdf$/),
      'application/pdf',
    )
    const llamada = (prisma.terminalOrder.update as jest.Mock).mock.calls[0][0]
    expect(llamada.where).toEqual({ id: 'ord_1' })
    expect(llamada.include).toEqual({ items: true })
    expect(Object.keys(llamada.data).sort()).toEqual(
      [
        'paymentStatus',
        'speiApprovalToken',
        'speiProofMimeType',
        'speiProofUploadedAt',
        'speiProofUrl',
        'speiRejectionReason',
        'speiTokenExpiresAt',
      ].sort(),
    )
    expect(sendSpeiProofForSalesMock).toHaveBeenCalledWith(expect.objectContaining({ isResubmit: true }))
    // Codex C r5 #5: LIGA no deja asiento nuevo (como develop), aunque llegue quién subió.
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('(Codex C r5 #5) LIGA con quién subió: no escribe en la bitácora', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('LIGA'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', items: [] })
    await uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo, staffId: 'staff_duena' })
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('(Codex C r5 #5) CON_DEPOSITO: después de escribir, PEDIDO_TERMINAL_COMPROBANTE_SUBIDO a nombre de quien subió, con el archivo y si venía de un rechazo', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('CON_DEPOSITO', 'REJECTED'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', items: [] })

    await uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo, staffId: 'staff_duena' })

    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff_duena',
      venueId: 'v',
      action: 'PEDIDO_TERMINAL_COMPROBANTE_SUBIDO',
      entity: 'TerminalOrder',
      entityId: 'ord_1',
      data: {
        orderNumber: 'AVO-0001',
        archivo: expect.stringMatching(/^proof-c[a-z0-9]{24}\.pdf$/),
        nombreOriginal: 'r.pdf',
        mimeType: 'application/pdf',
        desdeRechazo: true,
      },
    })
    expect(logActionMock.mock.calls[0][0].data.archivo).toBe(uploadFileMock.mock.calls[0][1].split('/').pop())
    expect((prisma.terminalOrder.update as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(logActionMock.mock.invocationCallOrder[0])
  })

  it('LIGA (r19 #1): un P2025 del update sale igual que en develop (sin «ya no acepta comprobantes»)', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('LIGA'))
    const p2025 = Object.assign(new Error('Record to update not found.'), { code: 'P2025' })
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(p2025)
    await expect(uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo })).rejects.toBe(p2025)
  })

  it('CON_DEPOSITO: archivo propio proof-<cuid>.<ext> y escritura condicionada al estado', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('CON_DEPOSITO'))
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', items: [] })

    await uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo })

    expect(uploadFileMock.mock.calls[0][1]).toMatch(/^dev\/venues\/v\/tpv-orders\/ord_1\/proof-c[a-z0-9]{24}\.pdf$/)
    expect((prisma.terminalOrder.update as jest.Mock).mock.calls[0][0].where).toEqual({
      id: 'ord_1',
      paymentStatus: { in: ['AWAITING_PROOF', 'REJECTED'] },
    })
  })

  it('CON_DEPOSITO: si el pedido ya avanzó (otra subida, aprobado o vencido) → 409 «Este pedido ya no acepta comprobantes» sin correo', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('CON_DEPOSITO'))
    ;(prisma.terminalOrder.update as jest.Mock).mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }))
    await expect(uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo, staffId: 'staff_duena' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este pedido ya no acepta comprobantes',
    })
    expect(sendSpeiProofForSalesMock).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('CON_DEPOSITO: la revisión del estado va ANTES de escribir el archivo', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue(pedido('CON_DEPOSITO', 'EXPIRED'))
    await expect(uploadSpeiProof({ orderId: 'ord_1', venueId: 'v', file: archivo })).rejects.toThrow(/estado EXPIRED/)
    expect(uploadFileMock).not.toHaveBeenCalled()
  })
})

describe('approveSpei · familia A (la liga del correo no hace consultas nuevas)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('una lectura y una escritura, como develop', async () => {
    ;(prisma.terminalOrder.findUnique as jest.Mock).mockResolvedValue({
      id: 'ord_1',
      paymentStatus: 'PROOF_UPLOADED',
      speiApprovalToken: 'T1',
      items: [],
    })
    ;(prisma.terminalOrder.update as jest.Mock).mockResolvedValue({ id: 'ord_1', paymentStatus: 'PAID', items: [] })
    await approveSpei({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })
    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledTimes(1)
    expect(prisma.terminalOrder.findUnique).toHaveBeenCalledWith({ where: { id: 'ord_1' }, include: { items: true } })
    expect(prisma.terminalOrder.update).toHaveBeenCalledTimes(1)
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(sendPaymentConfirmedMock).toHaveBeenCalledTimes(1)
    expect(sendSerialAssignmentRequestMock).toHaveBeenCalledTimes(1)
  })
})

/**
 * hz:7ec64f51:D13 — aprobar o rechazar con sesión, desde el pedido en el SUPERADMIN. No depende de la liga (que vence a los 7 días o
 * pudo no llegar): lo que casa es la hora en que se subió el comprobante que la persona tenía en pantalla.
 */
describe('approveSpei y rejectSpei con sesión (SUPERADMIN)', () => {
  const SUBIDO = new Date('2026-12-24T15:00:00.123Z')
  const OTRO = new Date('2026-12-24T16:00:00.456Z')
  const pedido = (extra: Record<string, unknown> = {}) => ({
    id: 'ord_1',
    orderNumber: 'AVO-0001',
    venueId: 'v',
    totalCents: 116000,
    paymentStatus: 'PROOF_UPLOADED',
    // La liga venció hace mucho: aquí no cuenta.
    speiApprovalToken: 'T-VENCIDA',
    speiTokenExpiresAt: new Date('2026-01-01T00:00:00.000Z'),
    speiProofUploadedAt: SUBIDO,
    aprobacionSpei: 'LIGA',
    items: [],
    ...extra,
  })
  const quien = { staffId: 'staff_1', comprobanteSubidoEn: SUBIDO }
  const aprobar = () => approveSpei({ orderId: 'ord_1', approvedBy: 'ana@avoqado.test', ...quien })
  const rechazar = () => rejectSpei({ orderId: 'ord_1', reason: 'El monto no coincide', rejectedBy: 'ana@avoqado.test', ...quien })
  const noCaso = () => Object.assign(new Error('not found'), { code: 'P2025' })
  const buscar = prisma.terminalOrder.findUnique as jest.Mock
  const escribir = prisma.terminalOrder.update as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    escribir.mockReset().mockResolvedValue(pedido({ paymentStatus: 'PAID' }))
    buscar.mockReset()
  })

  it('aprueba aunque la liga haya vencido: casa con el comprobante, guarda quién fue y deja asiento a su nombre', async () => {
    buscar.mockResolvedValue(pedido())
    await aprobar()
    const { where, data } = escribir.mock.calls[0][0]
    expect(where).toEqual({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiProofUploadedAt: SUBIDO })
    expect(data).toMatchObject({ paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS', speiApprovedBy: 'ana@avoqado.test' })
    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff_1',
      venueId: 'v',
      action: 'PEDIDO_TERMINAL_SPEI_APROBADO',
      entity: 'TerminalOrder',
      entityId: 'ord_1',
      data: { orderNumber: 'AVO-0001', totalCents: 116000, aprobadoPor: 'ana@avoqado.test' },
    })
    expect(sendPaymentConfirmedMock).toHaveBeenCalledTimes(1)
  })

  it('rechaza: casa con el comprobante, avisa al cliente y deja asiento a su nombre', async () => {
    buscar.mockResolvedValue(pedido())
    escribir.mockResolvedValue(pedido({ paymentStatus: 'REJECTED' }))
    await rechazar()
    const { where, data } = escribir.mock.calls[0][0]
    expect(where).toEqual({ id: 'ord_1', paymentStatus: 'PROOF_UPLOADED', speiProofUploadedAt: SUBIDO })
    expect(data).toMatchObject({
      paymentStatus: 'REJECTED',
      speiRejectionReason: 'El monto no coincide',
      speiApprovedBy: 'ana@avoqado.test',
    })
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'staff_1',
        action: 'PEDIDO_TERMINAL_COMPROBANTE_RECHAZADO',
        data: { orderNumber: 'AVO-0001', motivo: 'El monto no coincide', via: 'superadmin' },
      }),
    )
    expect(sendSpeiRejectedMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['aprobar', aprobar],
    ['rechazar', rechazar],
  ])('%s: subieron otro comprobante → 409 COMPROBANTE_CAMBIO, sin escribir ni mandar correos', async (_, decidir) => {
    buscar.mockResolvedValue(pedido({ speiProofUploadedAt: OTRO }))
    await expect(decidir()).rejects.toMatchObject({ statusCode: 409, code: 'COMPROBANTE_CAMBIO' })
    expect(escribir).not.toHaveBeenCalled()

    // Lo mismo si cambió entre leer y escribir: la garantía es la escritura.
    buscar.mockReset().mockResolvedValueOnce(pedido()).mockResolvedValueOnce({ paymentStatus: 'PROOF_UPLOADED' })
    escribir.mockRejectedValue(noCaso())
    await expect(decidir()).rejects.toMatchObject({ statusCode: 409, code: 'COMPROBANTE_CAMBIO' })

    expect(logActionMock).not.toHaveBeenCalled()
    expect(sendPaymentConfirmedMock).not.toHaveBeenCalled()
    expect(sendSpeiRejectedMock).not.toHaveBeenCalled()
  })

  it.each([
    ['aprobar', aprobar],
    ['rechazar', rechazar],
  ])('%s: otra persona lo decidió primero → 409 SIN_COMPROBANTE con el estado, sin correos', async (_, decidir) => {
    buscar.mockResolvedValueOnce(pedido()).mockResolvedValueOnce({ paymentStatus: 'PAID' })
    escribir.mockRejectedValue(noCaso())
    await expect(decidir()).rejects.toMatchObject({
      statusCode: 409,
      code: 'SIN_COMPROBANTE',
      message: expect.stringContaining('estado actual: PAID'),
    })
    expect(logActionMock).not.toHaveBeenCalled()
    expect(sendPaymentConfirmedMock).not.toHaveBeenCalled()
  })

  it('un pedido que no existe es 404', async () => {
    buscar.mockResolvedValue(null)
    await expect(aprobar()).rejects.toMatchObject({ statusCode: 404 })
    await expect(rechazar()).rejects.toMatchObject({ statusCode: 404 })
  })

  it('la liga del correo sigue sin asiento: no identifica a nadie', async () => {
    buscar.mockResolvedValue(pedido({ speiApprovalToken: 'T1' }))
    await approveSpei({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })
    expect(logActionMock).not.toHaveBeenCalled()
  })
})
