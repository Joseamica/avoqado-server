/**
 * S2b (Q58): la venta de mostrador nace y se cobra con saldo en UNA transacción (`payGiftCardOnNewOrder`). Aquí: el orden de
 * los candados (Q91), quién queda en la cuenta y quién en el cobro (Q76/Q110), la propina del cuerpo (la del COBRO), el sello de
 * un rechazo de dentro y el gate de la auditoría del turno. Lo de Postgres real (nada a medias, la otra caja, la carrera) vive en
 * `tests/integration/giftCards/cobroEnCuentaNueva.integration.test.ts`.
 */
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  createSalePostingInTx: jest.fn().mockResolvedValue(null),
  applySalePosting: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({ awardLoyaltyForPaidOrder: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/mobile/areaTicketV7.mobile.service', () => ({
  lockAreaTicketCheckoutForPayment: jest.fn().mockResolvedValue(null),
  finalizeAreaTicketPaymentInTransaction: jest.fn().mockResolvedValue({ areaTicketOrder: false }),
}))
jest.mock('@/services/giftCards/giftCardTender', () => ({
  ...jest.requireActual('@/services/giftCards/giftCardTender'),
  ensureGiftCardTender: jest.fn().mockResolvedValue({ id: 'tt-gift', revision: 1 }),
  resolveGiftCardTenderForChargeInTx: jest.fn().mockResolvedValue({
    tenderTypeId: 'tt-gift',
    tenderRevision: 1,
    method: 'OTHER',
    tenderLabel: 'Tarjeta de regalo',
    tenderCountsAsCash: false,
    tenderCaptureTip: true,
    tenderSatFormaPago: '01',
    tenderCommissionPercent: null,
    fundsFlow: 'EXTERNAL_RECORDED',
  }),
}))
const lockGiftCardsMock = jest.fn()
const canjearMock = jest.fn()
jest.mock('@/services/giftCards/giftCardLedger', () => ({
  ...jest.requireActual('@/services/giftCards/giftCardLedger'),
  lockGiftCardsForUpdate: (...a: unknown[]) => lockGiftCardsMock(...a),
  canjearSobresEnTx: (...a: unknown[]) => canjearMock(...a),
}))
const resolverPruebaMock = jest.fn()
jest.mock('@/services/giftCards/giftCardProof', () => ({
  ...jest.requireActual('@/services/giftCards/giftCardProof'),
  resolverPrueba: (...a: unknown[]) => resolverPruebaMock(...a),
}))
const canjearPremioMock = jest.fn()
const avisarPremioMock = jest.fn()
/** S4: `pay-new-order` canjea y debita en la misma transacción: es un cobro del momento, con saldo (no efectivo). */
const CAJA_VIEJA = { tipo: 'CAJA', partesAware: false, comboAware: false, replica: false, cobroDelMomento: true }
const CAJA_NUEVA = { ...CAJA_VIEJA, partesAware: true }
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  ...jest.requireActual('@/services/wallet/redeemStampReward.service'),
  canjearPremioEnTx: (...a: unknown[]) => canjearPremioMock(...a),
  avisarPremioCanjeado: (...a: unknown[]) => avisarPremioMock(...a),
}))
// El gate de la auditoría del turno: se resuelve FUERA de la transacción y llega al auditor del núcleo (4.º argumento).
const mockResolverConciliacion = jest.fn()
const mockAuditorDelTurno = jest.fn()
jest.mock('@/services/shared/paymentShiftClaim', () => ({
  ...jest.requireActual('@/services/shared/paymentShiftClaim'),
  resolvePaymentShiftReconciliationEnabled: (...a: unknown[]) => mockResolverConciliacion(...a),
  recordPendingPaymentShiftReconciliation: (...a: unknown[]) => mockAuditorDelTurno(...a),
}))

import { Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { generateGiftCardCode, hashGiftCardCode } from '@/services/giftCards/giftCardCode'
import { rechazoSellado, reiniciarSellosParaPruebas } from '@/services/giftCards/giftCardPayKey'
import { montoDelCobroConSaldoEnTx, payGiftCardOnNewOrder } from '@/services/mobile/order.mobile.service'
import { COMBO_CON_TARJETA_DE_REGALO } from '@/services/wallet/ventaConCombo'
import { prismaMock } from '../../../__helpers__/setup'

// Dirección A (hz:ca384958:D3): «Tarjeta de regalo» con combo sale APAGADA. Las pruebas del mecanismo guardado la prenden en su bloque.
const COMBO_CON_REGALO_DE_FABRICA = COMBO_CON_TARJETA_DE_REGALO.encendido
afterEach(() => {
  COMBO_CON_TARJETA_DE_REGALO.encendido = COMBO_CON_REGALO_DE_FABRICA
})

const D = (v: number) => new Prisma.Decimal(v)
const codigo = generateGiftCardCode()
const RELOJ_DE_LA_BASE = Date.parse('2026-10-21T18:00:00.000Z')
const sqlDe = (a: any): string => (Array.isArray(a) ? a.join('?') : String(a?.sql ?? ''))
const LLAVE = 'nueva-0001'

const sobreBloqueado = (over: Record<string, unknown> = {}) => ({
  id: 'gc-1',
  venueId: 'venue-1',
  codeHash: hashGiftCardCode(codigo.normalized),
  pageToken: 'liga-de-la-tarjeta-000000000',
  recipientPhone: null,
  deliveryChannel: 'PRINTED',
  status: 'ACTIVE',
  balance: D(1000),
  initialAmount: D(1000),
  expiresAt: null,
  activatedAt: new Date('2026-09-01T18:00:00Z'),
  validityMonths: null,
  customerId: null,
  ...over,
})

const venta = (over: Record<string, unknown> = {}) =>
  ({
    items: [{ name: 'Blusa', quantity: 1, unitPrice: 100000 }],
    staffId: 'staff-A',
    orderType: 'TAKEOUT',
    source: 'AVOQADO_ANDROID',
    idempotencyKey: LLAVE,
    proof: { kind: 'CODE', code: codigo.display },
    amount: D(400),
    tip: D(0),
    deviceId: 'dev-1',
    procesadoPor: 'staff-A',
    ...over,
  }) as unknown as Parameters<typeof payGiftCardOnNewOrder>[1]

/** Lo que pasó, en orden: el candado de la llave, el de `externalId`, la cuenta, el premio, el cobro. */
let pasos: string[]

beforeEach(() => {
  jest.clearAllMocks()
  reiniciarSellosParaPruebas()
  pasos = []
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.$executeRaw.mockImplementation(async (plantilla: any) => {
    if (sqlDe(plantilla).includes('pg_advisory_xact_lock')) pasos.push('llave')
    return 1
  })
  prismaMock.$queryRaw.mockImplementation(async (plantilla: any) => {
    const sql = sqlDe(plantilla)
    if (sql.includes('clock_timestamp')) return [{ ms: BigInt(RELOJ_DE_LA_BASE) }]
    if (sql.includes('hashtextextended')) {
      pasos.push('externalId')
      return [{ pg_advisory_xact_lock: '' }]
    }
    return [{ id: 'order-1' }]
  })
  resolverPruebaMock.mockImplementation(jest.requireActual('@/services/giftCards/giftCardProof').resolverPrueba)
  prismaMock.giftCard.findFirst.mockReset().mockResolvedValue({ id: 'gc-1', codeLast4: codigo.last4 })
  prismaMock.staffVenue.findFirst.mockImplementation(async (a: any) => ({
    id: `sv-${a?.where?.staffId}`,
    staffId: a?.where?.staffId,
    venueId: 'venue-1',
    active: true,
  }))
  prismaMock.payment.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.payment.findMany.mockResolvedValue([])
  // D1 (hz:bfdfe409:D1): el canje del premio lee los cobros registrados y la solicitud de la terminal; aquí ninguno.
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.orderItem.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.orderItem.findMany.mockResolvedValue([])
  // La cuenta recién creada: `findUnique` por llave de la venta no existe todavía; por id, la relee el núcleo del cobro.
  prismaMock.order.findUnique.mockImplementation(async (a: any) =>
    a?.where?.venueId_externalId
      ? null
      : {
          id: 'order-1',
          orderNumber: 'ORD-1',
          paymentStatus: 'PENDING',
          subtotal: D(1000),
          discountAmount: D(0),
          serviceChargeAmount: D(0),
          status: 'CONFIRMED',
          contratoDePrecio: 'IVA_INCLUIDO',
          taxAmount: D(0),
          originSystem: 'AVOQADO',
          version: 1,
          areaTicketCode: null,
          tableId: null,
          total: D(1000),
          paidAmount: D(0),
          remainingBalance: D(1000),
        },
  )
  prismaMock.order.create.mockImplementation(async ({ data }: any) => {
    pasos.push('order.create')
    return {
      id: 'order-1',
      orderNumber: data.orderNumber,
      type: data.type,
      source: data.source,
      total: data.total,
      items: [],
      promotions: [],
    }
  })
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.payment.create.mockImplementation(async ({ data }: any) => {
    pasos.push('payment.create')
    return { id: 'payment-1', createdAt: new Date(), receipts: [], ...data }
  })
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue(null)
  lockGiftCardsMock.mockResolvedValue([sobreBloqueado()])
  canjearMock.mockResolvedValue([{ giftCardId: 'gc-1', amount: D(400), balanceAfter: D(600) }])
  canjearPremioMock.mockImplementation(async () => {
    pasos.push('premio')
    return {
      reward: { id: 'rw-1', customerId: 'cus-1', rewardType: 'FIXED_AMOUNT', rewardLabel: '$100 de premio' },
      discountAmount: 100,
      totals: {},
    }
  })
  mockResolverConciliacion.mockResolvedValue(true)
  mockAuditorDelTurno.mockResolvedValue(undefined)
})

describe('payGiftCardOnNewOrder', () => {
  it('🔴 el tip del cuerpo es la propina del COBRO (pesos), no la de la orden: la cuenta nace con tipAmount 0', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ tip: D(20) }))
    expect(prismaMock.order.create.mock.calls[0][0].data.tipAmount).toEqual(D(0))
    expect(prismaMock.payment.create.mock.calls[0][0].data).toMatchObject({ amount: 400, tipAmount: 20, idempotencyKey: LLAVE })
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(420))
  })

  it('🔴 Q76: cajera A elige al vendedor B ⇒ la cuenta queda de B y el cobro (y su REDEEM) lo procesó A', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ staffId: 'staff-B', procesadoPor: 'staff-A' }))
    expect(prismaMock.order.create.mock.calls[0][0].data).toMatchObject({ servedById: 'staff-B', createdById: 'staff-B' })
    expect(prismaMock.payment.create.mock.calls[0][0].data).toMatchObject({ processedById: 'staff-A' })
    expect(canjearMock.mock.calls[0][1]).toMatchObject({ staffId: 'staff-A' })
  })

  it('sin otro vendedor (la app manda la sesión, como `POST /orders`) los dos son A', async () => {
    await payGiftCardOnNewOrder('venue-1', venta())
    expect(prismaMock.order.create.mock.calls[0][0].data).toMatchObject({ servedById: 'staff-A', createdById: 'staff-A' })
    expect(prismaMock.payment.create.mock.calls[0][0].data).toMatchObject({ processedById: 'staff-A' })
  })

  it('la cuenta nace con la llave del cobro (`giftpay:` + llave), del tipo pedido y sin mesa', async () => {
    const r = await payGiftCardOnNewOrder('venue-1', venta())
    expect(prismaMock.order.create.mock.calls[0][0].data).toMatchObject({
      externalId: `giftpay:${LLAVE}`,
      tableId: null,
      type: 'TAKEOUT',
      source: 'AVOQADO_ANDROID',
    })
    expect(r).toMatchObject({ paymentId: 'payment-1', orderId: 'order-1', amount: 400, replay: false })
  })

  it('segunda red: si mesa, externalId o splitType llegaran al servicio (el esquema rechaza los dos primeros con 400), los pisa', async () => {
    const r = await payGiftCardOnNewOrder('venue-1', venta({ tableId: 'mesa-9', splitType: 'EQUAL', externalId: 'otra' } as any))
    expect(prismaMock.order.create.mock.calls[0][0].data).toMatchObject({
      externalId: `giftpay:${LLAVE}`,
      tableId: null,
      type: 'TAKEOUT',
      source: 'AVOQADO_ANDROID',
    })
    expect(r).toMatchObject({ paymentId: 'payment-1', orderId: 'order-1', amount: 400, replay: false })
  })

  it('🔴 Q91: lo PRIMERO de la transacción es el candado de la llave, antes del de `externalId` y de cualquier escritura', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))
    expect(pasos).toEqual(['llave', 'externalId', 'order.create', 'premio', 'payment.create'])
    expect(canjearPremioMock).toHaveBeenCalledWith(prismaMock, 'venue-1', 'order-1', 'rw-1', { origen: CAJA_VIEJA })
  })

  it('🔴 Q91: `vigente` de la prueba se juzga con la hora que leyó el candado de la llave (la MISMA llamada)', async () => {
    const vigente = jest.fn(() => true)
    resolverPruebaMock.mockResolvedValue({ giftCardId: 'gc-1', last4: codigo.last4, vigente, rechazo: jest.fn() })
    await payGiftCardOnNewOrder('venue-1', venta())
    expect(vigente).toHaveBeenCalledWith(sobreBloqueado(), new Date(RELOJ_DE_LA_BASE))
  })

  it('🔴 el gate de la auditoría del turno se resuelve FUERA de la transacción y llega al auditor del núcleo', async () => {
    mockResolverConciliacion.mockResolvedValue(false)
    await payGiftCardOnNewOrder('venue-1', venta())
    expect(mockResolverConciliacion).toHaveBeenCalledWith(prismaMock, 'venue-1')
    expect(mockResolverConciliacion.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.$transaction.mock.invocationCallOrder[0])
    expect(mockAuditorDelTurno).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ reconciliationEnabled: false }))
  })

  describe('Q91: la llave ya tiene su cobro cuando el candado se suelta', () => {
    /** El primer `findUnique` (el atajo) no ve nada; el de dentro del candado ve el cobro de la ganadora. */
    function ganadoraConHuella(huella: string | null) {
      let llamadasPorId = 0
      prismaMock.payment.findUnique.mockImplementation(async (a: any) => {
        if (a?.select?.tenderType)
          return {
            id: 'pay-ganador',
            orderId: 'order-ganadora',
            amount: D(400),
            tipAmount: D(0),
            tenderType: { systemKind: 'GIFT_CARD' },
            order: { orderNumber: 'ORD-G' },
            receipts: [],
          }
        llamadasPorId += 1
        return llamadasPorId === 1 ? null : { id: 'pay-ganador' }
      })
      prismaMock.payment.findFirst.mockResolvedValue({ order: { externalId: `giftpay:${LLAVE}` } })
      prismaMock.giftCardActivity.findMany.mockResolvedValue([
        { giftCardId: 'gc-1', amount: D(400), balanceAfter: D(600), giftCard: { codeLast4: codigo.last4 } },
      ])
      prismaMock.giftCardActivity.findFirst.mockResolvedValue(huella === null ? null : { operationHash: huella })
    }

    /** La huella del cuerpo, tal como la guardó el primer envío en su REDEEM. */
    async function huellaDe(over: Record<string, unknown> = {}): Promise<string> {
      await payGiftCardOnNewOrder('venue-1', venta(over))
      const huella = canjearMock.mock.calls[0][1].operationHash
      expect(typeof huella).toBe('string')
      jest.clearAllMocks()
      reiniciarSellosParaPruebas()
      pasos = []
      return huella
    }

    it('mismo cuerpo ⇒ ni cuenta ni premio: responde la ganadora como `replay`', async () => {
      const huella = await huellaDe({ stampRewardId: 'rw-1' })
      ganadoraConHuella(huella)
      const r = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))
      expect(r).toMatchObject({ paymentId: 'pay-ganador', orderId: 'order-ganadora', replay: true })
      expect(pasos).toEqual(['llave'])
      expect(prismaMock.order.create).not.toHaveBeenCalled()
      expect(canjearPremioMock).not.toHaveBeenCalled()
    })

    it('🔴 otro cuerpo con la misma llave ⇒ 409 IDEMPOTENCY_KEY_REUSED, nunca la venta ganadora como `replay`', async () => {
      const huella = await huellaDe()
      ganadoraConHuella(huella)
      await expect(
        payGiftCardOnNewOrder('venue-1', venta({ items: [{ name: 'Falda', quantity: 1, unitPrice: 100000 }] })),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })
      expect(prismaMock.order.create).not.toHaveBeenCalled()
    })

    // Unión con develop: el descuento de catálogo de la cuenta (`orderDiscountId`) cambia lo que la venta debe, así que es OTRO
    // cuerpo. Sin él en la huella, la misma llave con otro descuento salía como `replay` de la primera venta.
    it('🔴 unión: el mismo cuerpo con otro descuento de catálogo de la cuenta ⇒ 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const huella = await huellaDe()
      ganadoraConHuella(huella)
      await expect(payGiftCardOnNewOrder('venue-1', venta({ orderDiscountId: 'desc-1' }))).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
        statusCode: 409,
      })
      expect(prismaMock.order.create).not.toHaveBeenCalled()
    })

    // Codex unión r1 #2: «Pagar después» decide si el resto es deuda del cliente; la misma llave con otra decisión es otro cuerpo.
    it('🔴 unión: el mismo cuerpo con otro «Pagar después» ⇒ 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const huella = await huellaDe({ payLater: false })
      ganadoraConHuella(huella)
      await expect(payGiftCardOnNewOrder('venue-1', venta({ payLater: true }))).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
        statusCode: 409,
      })
      expect(prismaMock.order.create).not.toHaveBeenCalled()
    })

    it('la huella NO lleva quién lo empezó ni quién vende (Q110): el reenvío de otra sesión es el mismo cuerpo', async () => {
      const huella = await huellaDe()
      ganadoraConHuella(huella)
      const r = await payGiftCardOnNewOrder('venue-1', venta({ staffId: 'staff-B', procesadoPor: 'staff-B' }))
      expect(r.replay).toBe(true)
    })
  })

  it('🔴 Q60: un premio que ya no aplica rechaza TODO con 409 GIFT_CARD_STAMP_REWARD_NOT_APPLIED, y el rechazo se SELLA', async () => {
    canjearPremioMock.mockRejectedValue(new BadRequestError('Este premio ya fue canjeado.'))
    const error = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' })).catch(e => e)
    expect(error).toMatchObject({
      code: 'GIFT_CARD_STAMP_REWARD_NOT_APPLIED',
      statusCode: 409,
      message: 'Ese premio ya no aplica a esta venta. Quítalo y vuelve a cobrar.',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(rechazoSellado('venue-1', LLAVE)).toBe(error)
  })

  // Tarjeta de sellos fase 1: sin la pieza (o con las partes dañadas) el 409 dice QUÉ pasó, con el mismo código de siempre.
  it.each([
    ['STAMP_REWARD_MISSING_PARTS', 'Agrega Café para usar el premio'],
    ['STAMP_REWARD_PARTS_UNREADABLE', 'No se pudo leer el premio; avisa a soporte'],
  ])('un premio rechazado por %s lleva su texto en el 409 (no el genérico)', async (codigo, mensaje) => {
    canjearPremioMock.mockRejectedValue(new BadRequestError(mensaje, codigo))
    const error = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' })).catch(e => e)
    expect(error).toMatchObject({ code: 'GIFT_CARD_STAMP_REWARD_NOT_APPLIED', statusCode: 409, message: mensaje })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('🔴 un error que no es del premio (la base) al canjearlo sube tal cual: ni se vuelve 409 ni se sella', async () => {
    const deLaBase = new Error('la base no contesta')
    canjearPremioMock.mockRejectedValue(deLaBase)
    await expect(payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))).rejects.toBe(deLaBase)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(rechazoSellado('venue-1', LLAVE)).toBeNull()
  })

  it('🔴 segunda red: la cuenta `giftpay:<llave>` ya existe sin su cobro ⇒ 409 IDEMPOTENCY_KEY_REUSED, sin crear nada y sin sellar', async () => {
    prismaMock.order.findUnique.mockImplementation(async (a: any) =>
      a?.where?.venueId_externalId?.externalId === `giftpay:${LLAVE}` ? { id: 'order-huerfana', items: [], promotions: [] } : null,
    )
    await expect(payGiftCardOnNewOrder('venue-1', venta())).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(rechazoSellado('venue-1', LLAVE)).toBeNull()
  })

  it('un saldo que no alcanza (dentro de la transacción) también se sella', async () => {
    lockGiftCardsMock.mockResolvedValue([sobreBloqueado({ balance: D(100) })])
    const error = await payGiftCardOnNewOrder('venue-1', venta()).catch(e => e)
    expect(error).toMatchObject({ code: 'GIFT_CARD_INSUFFICIENT_BALANCE' })
    expect(rechazoSellado('venue-1', LLAVE)).toBe(error)
  })

  it('una llave sellada responde su rechazo sin abrir transacción', async () => {
    canjearPremioMock.mockRejectedValue(new BadRequestError('Este premio ya fue canjeado.'))
    const primero = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' })).catch(e => e)
    prismaMock.$transaction.mockClear()
    await expect(payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))).rejects.toBe(primero)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('llave, prueba o monto mal formados: 400 antes de leer nada', async () => {
    await expect(payGiftCardOnNewOrder('venue-1', venta({ idempotencyKey: 'corta' }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(payGiftCardOnNewOrder('venue-1', venta({ amount: new Prisma.Decimal('10.001') }))).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(payGiftCardOnNewOrder('venue-1', venta({ proof: { kind: 'WALLET_PASS', qrToken: 'qr' } }))).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // Tarjeta de sellos fase 1 (spec 2026-12-02 §5.4): la caja vieja estimó «lo más caro»; el canje calcula como ella.
  it('sin la marca el saldo de regalo cobra lo mismo que estimó la caja', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))
    expect(canjearPremioMock).toHaveBeenCalledWith(prismaMock, 'venue-1', 'order-1', 'rw-1', { origen: CAJA_VIEJA })
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(400))
    expect(prismaMock.payment.create).toHaveBeenCalled()
  })

  it('con la marca y sin la pieza no debita saldo ni quema el premio', async () => {
    // El canje de verdad (no el doble): la cuenta trae una blusa y el premio es un café.
    canjearPremioMock.mockImplementation(jest.requireActual('@/services/wallet/redeemStampReward.service').canjearPremioEnTx)
    prismaMock.order.findFirst.mockResolvedValue({
      id: 'order-1',
      customerId: 'cus-1',
      subtotal: D(1000),
      discountAmount: D(0),
      paymentStatus: 'PENDING',
      paidAmount: D(0),
      originSystem: 'AVOQADO',
      status: 'CONFIRMED',
    })
    prismaMock.stampReward.findFirst.mockResolvedValue({
      id: 'rw-1',
      venueId: 'venue-1',
      customerId: 'cus-1',
      status: 'PENDING',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardProductId: null,
      rewardLabel: 'Café gratis',
      parts: [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }],
      expiresAt: null,
      updatedAt: new Date('2026-12-01T18:00:00Z'),
    })
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-blusa', productId: null, product: null, unitPrice: D(1000), quantity: 1, weightQuantity: null, total: D(1000) },
    ])
    prismaMock.orderDiscount.findMany.mockResolvedValue([])

    const error = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true })).catch(e => e)

    expect(canjearPremioMock).toHaveBeenCalledWith(prismaMock, 'venue-1', 'order-1', 'rw-1', { origen: CAJA_NUEVA })
    expect(error).toMatchObject({ code: 'GIFT_CARD_STAMP_REWARD_NOT_APPLIED', statusCode: 409, message: 'Agrega Café para usar el premio' })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(canjearMock).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('el premio aplicado deja su bitácora y su aviso DESPUÉS del commit (como la creación de hoy)', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', staffId: 'staff-B' }))
    expect(avisarPremioMock).toHaveBeenCalledWith('venue-1', 'order-1', 'rw-1', expect.objectContaining({ id: 'rw-1' }), 100, 'staff-B')
    expect(avisarPremioMock.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.payment.create.mock.invocationCallOrder[0])
  })
})

/**
 * Codex código r1 · H2 (hz:ca384958:D2): una liquidación con saldo no se vuelve abono porque el premio cambió entre la estimación
 * y el canje. Con la marca, el esperado de la caja (centavos, el campo de siempre) llega al canje; si no cuadra, 409 y la transacción
 * se deshace: ni saldo debitado ni premio gastado. Sin la marca, ni el canje ni la huella cambian.
 */
describe('H2 · pay-new-order con el monto del premio que calculó la caja', () => {
  const { operationHash } = require('@/utils/operationHash')

  const premioDeCafe = () => {
    canjearPremioMock.mockImplementation(jest.requireActual('@/services/wallet/redeemStampReward.service').canjearPremioEnTx)
    prismaMock.order.findFirst.mockResolvedValue({
      id: 'order-1',
      customerId: 'cus-1',
      subtotal: D(1000),
      discountAmount: D(0),
      paymentStatus: 'PENDING',
      paidAmount: D(0),
      originSystem: 'AVOQADO',
      status: 'CONFIRMED',
    })
    prismaMock.stampReward.findFirst.mockResolvedValue({
      id: 'rw-1',
      venueId: 'venue-1',
      customerId: 'cus-1',
      status: 'PENDING',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardProductId: null,
      rewardLabel: 'Café gratis',
      parts: [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }],
      expiresAt: null,
      updatedAt: new Date('2026-12-01T18:00:00Z'),
    })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'oi-cafe',
        productId: 'p-cafe',
        product: { categoryId: 'c' },
        unitPrice: D(45),
        quantity: 1,
        weightQuantity: null,
        total: D(45),
      },
    ])
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
  }

  it('con la marca, el esperado llega al canje en pesos; si cuadra, se cobra', async () => {
    await payGiftCardOnNewOrder(
      'venue-1',
      venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, stampRewardExpectedDiscount: 10000 }),
    )
    expect(canjearPremioMock).toHaveBeenCalledWith(prismaMock, 'venue-1', 'order-1', 'rw-1', { origen: CAJA_NUEVA, descuentoEsperado: 100 })
    expect(prismaMock.payment.create).toHaveBeenCalled()
  })

  it('🔴 esperado distinto ⇒ 409 STAMP_REWARD_AMOUNT_CHANGED con el monto nuevo; ni saldo debitado ni premio gastado', async () => {
    premioDeCafe()
    const error = await payGiftCardOnNewOrder(
      'venue-1',
      venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, stampRewardExpectedDiscount: 9000 }),
    ).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      message: 'El premio ahora descuenta $45.00: revisa el cobro',
      details: { discount: 45 },
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(canjearMock).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('sin la marca el esperado se ignora: el canje calcula como hoy', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardExpectedDiscount: 9000 }))
    expect(canjearPremioMock.mock.calls[0][4]).toEqual({ origen: CAJA_VIEJA })
  })

  it('🔴 sin la marca la huella es la de hoy, byte por byte (los reintentos viejos siguen empatando)', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardExpectedDiscount: 9000 }))
    expect(canjearMock.mock.calls[0][1].operationHash).toBe(
      operationHash({
        items: [{ name: 'Blusa', quantity: 1, unitPrice: 100000 }],
        orderType: 'TAKEOUT',
        customerId: null,
        customerName: null,
        customerPhone: null,
        stampRewardId: 'rw-1',
        discount: 0,
        orderDiscountId: null,
        payLater: null,
        giftCardId: 'gc-1',
        amount: '400.00',
        tip: '0.00',
      }),
    )
  })

  it('con la marca la huella lleva el cálculo y el esperado: otro esperado es otro cuerpo', async () => {
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1' }))
    const vieja = canjearMock.mock.calls[0][1].operationHash
    jest.clearAllMocks()
    reiniciarSellosParaPruebas()
    await payGiftCardOnNewOrder(
      'venue-1',
      venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, stampRewardExpectedDiscount: 10000 }),
    )
    const conMarca = canjearMock.mock.calls[0][1].operationHash
    jest.clearAllMocks()
    reiniciarSellosParaPruebas()
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, stampRewardExpectedDiscount: 9000 }))
    const otroEsperado = canjearMock.mock.calls[0][1].operationHash
    expect(new Set([vieja, conMarca, otroEsperado]).size).toBe(3)
  })
})

/**
 * S4 (hz:ca384958:D3): `pay-new-order` canjea el premio y debita en la MISMA transacción, así que es un cobro del momento: un combo se
 * canjea ahí sólo en la caja que lo declara y con la generación que escaneó. Si no, 409 con su texto y nada debitado.
 */
describe('S4 · pay-new-order con un premio combo', () => {
  const { operationHash } = require('@/utils/operationHash')
  const GENERACION = '2026-10-01T12:00:00.000Z'
  beforeEach(() => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = true
  })

  const premioCombo = () => {
    canjearPremioMock.mockImplementation(jest.requireActual('@/services/wallet/redeemStampReward.service').canjearPremioEnTx)
    prismaMock.order.findFirst.mockResolvedValue({
      id: 'order-1',
      customerId: 'cus-1',
      subtotal: D(1000),
      discountAmount: D(0),
      paymentStatus: 'PENDING',
      paidAmount: D(0),
      originSystem: 'AVOQADO',
      status: 'CONFIRMED',
    })
    prismaMock.stampReward.findFirst.mockResolvedValue({
      id: 'rw-1',
      venueId: 'venue-1',
      customerId: 'cus-1',
      status: 'PENDING',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardProductId: null,
      rewardLabel: 'Pan y café',
      parts: [
        { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
      ],
      expiresAt: null,
      createdAt: new Date(GENERACION),
      updatedAt: new Date('2026-12-01T18:00:00Z'),
    })
    const renglon = (id: string, productId: string, precio: number) => ({
      id,
      productId,
      product: { categoryId: 'c' },
      unitPrice: D(precio),
      quantity: 1,
      weightQuantity: null,
      total: D(precio),
    })
    prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-pan', 'p-pan', 55), renglon('oi-cafe', 'p-cafe', 45)])
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
  }
  const nada = () => {
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(canjearMock).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  }

  it('sin comboAware con combo: 409 con «Actualiza la app para canjear este premio» y sin débito', async () => {
    premioCombo()
    const error = await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true })).catch(e => e)
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'GIFT_CARD_STAMP_REWARD_NOT_APPLIED',
      message: 'Actualiza la app para canjear este premio',
    })
    nada()
  })

  it('con comboAware pero sin versión: 409 «El premio cambió» y sin débito', async () => {
    premioCombo()
    const error = await payGiftCardOnNewOrder(
      'venue-1',
      venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, stampRewardComboAware: true }),
    ).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, message: 'El premio cambió: vuelve a leer la tarjeta' })
    nada()
  })

  it('con combo y esperado distinto: 409 y sin débito', async () => {
    premioCombo()
    const error = await payGiftCardOnNewOrder(
      'venue-1',
      venta({
        stampRewardId: 'rw-1',
        stampRewardPartsAware: true,
        stampRewardComboAware: true,
        stampRewardVersion: GENERACION,
        stampRewardExpectedDiscount: 9000,
      }),
    ).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, code: 'STAMP_REWARD_AMOUNT_CHANGED', details: { discount: 100 } })
    nada()
  })

  it('con combo y esperado igual: liquida', async () => {
    premioCombo()
    // Las reglas del combo (versión, marcas, cobro del momento) se prueban en `redeemStampReward.combo.test.ts`; aquí, que la venta con
    // saldo le pasa al canje lo que la caja declaró y, si el canje pasa, cobra.
    canjearPremioMock.mockResolvedValue({
      reward: { id: 'rw-1', customerId: 'cus-1', rewardType: 'FREE_PRODUCT', rewardLabel: 'Pan y café' },
      discountAmount: 100,
      totals: {},
    })
    await payGiftCardOnNewOrder(
      'venue-1',
      venta({
        stampRewardId: 'rw-1',
        stampRewardPartsAware: true,
        stampRewardComboAware: true,
        stampRewardVersion: GENERACION,
        stampRewardExpectedDiscount: 10000,
      }),
    )
    expect(canjearPremioMock.mock.calls[0][4]).toEqual({
      origen: { tipo: 'CAJA', partesAware: true, comboAware: true, replica: false, cobroDelMomento: true },
      descuentoEsperado: 100,
      generacionEsperada: new Date(GENERACION),
    })
    expect(prismaMock.payment.create).toHaveBeenCalled()
  })

  it('la huella cambia con comboAware y con stampRewardVersion (la de un cuerpo viejo no cambia: prueba de arriba)', async () => {
    const huella = async (over: Record<string, unknown>) => {
      jest.clearAllMocks()
      reiniciarSellosParaPruebas()
      await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardPartsAware: true, ...over }))
      return canjearMock.mock.calls[0][1].operationHash
    }
    const sin = await huella({})
    const conMarca = await huella({ stampRewardComboAware: true })
    const conVersion = await huella({ stampRewardComboAware: true, stampRewardVersion: GENERACION })
    expect(new Set([sin, conMarca, conVersion]).size).toBe(3)
    expect(typeof operationHash).toBe('function')
  })
})

/**
 * S5 (hz:ca384958:D3; giftCard.mobile): un combo con saldo de regalo se cobra en UN solo pago. Lo debitado tiene que ser lo que la venta
 * debe tras el premio (sin propina), con el importe confirmado; otro monto ⇒ 409 `STAMP_COMBO_ONE_PAYMENT` y la transacción se deshace
 * (ni débito ni canje). Un premio de una parte sigue con el abono de hoy.
 */
describe('giftCard.mobile · S5 un solo pago con el combo', () => {
  const GENERACION = '2026-10-01T12:00:00.000Z'
  const PARTES = [
    { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
    { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
  ]
  const conCombo = (over: Record<string, unknown> = {}) =>
    venta({
      stampRewardId: 'rw-1',
      stampRewardPartsAware: true,
      stampRewardComboAware: true,
      stampRewardVersion: GENERACION,
      stampRewardExpectedDiscount: 10000,
      amount: D(900),
      ...over,
    })
  /** La cuenta tras el premio: $1,000 − $100 = $900 por cobrar. */
  const cuentaConPremio = (descuento = 100) => {
    const base = prismaMock.order.findUnique.getMockImplementation()!
    prismaMock.order.findUnique.mockImplementation(async (a: any) => {
      const r: any = await base(a)
      return r && { ...r, discountAmount: D(descuento), total: D(1000 - descuento), remainingBalance: D(1000 - descuento) }
    })
  }
  const premioDe = (parts: unknown) =>
    canjearPremioMock.mockResolvedValue({
      reward: { id: 'rw-1', customerId: 'cus-1', rewardType: 'FREE_PRODUCT', rewardLabel: 'Pan y café', parts },
      discountAmount: 100,
      totals: {},
    })
  const peticionGuardada = () =>
    prismaMock.order.updateMany.mock.calls.map((c: any) => c[0].data?.stampRewardRequest).find((p: unknown) => p !== undefined)
  const sinDebito = () => {
    expect(canjearMock).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = true
    // Las pruebas de la llave (Q91) dejan una ganadora en `payment.findFirst`/`giftCardActivity`: aquí cada prueba empieza sin ella.
    // El combo liquida la cuenta: los efectos del cobro completo leen el cobro por su orden.
    prismaMock.payment.findFirst.mockReset().mockResolvedValue({ orderId: 'order-1' } as any)
    prismaMock.giftCardActivity.findFirst.mockReset()
    prismaMock.giftCardActivity.findMany.mockReset()
    cuentaConPremio()
    premioDe(PARTES)
  })

  it('🔴 dirección A: de fábrica, un combo con tarjeta de regalo ⇒ 409 STAMP_COMBO_NO_GIFT_CARD, sin débito ni canje', async () => {
    expect(COMBO_CON_REGALO_DE_FABRICA).toBe(false)
    COMBO_CON_TARJETA_DE_REGALO.encendido = COMBO_CON_REGALO_DE_FABRICA
    const error = await payGiftCardOnNewOrder('venue-1', conCombo()).catch(e => e)
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_COMBO_NO_GIFT_CARD',
      message: 'El premio combo todavía no se puede pagar con tarjeta de regalo. Cobra de otra forma o quita el premio.',
    })
    sinDebito()
    // El canje corrió dentro de la transacción que se deshace con el 409: no queda petición guardada ni premio quemado.
    expect(peticionGuardada()).toBeUndefined()
  })

  it('dirección A: de fábrica, un premio de UNA parte con tarjeta de regalo sigue igual', async () => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = COMBO_CON_REGALO_DE_FABRICA
    premioDe([PARTES[0]])
    await payGiftCardOnNewOrder('venue-1', conCombo())
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(900))
  })

  it('combo con saldo por todo lo que debe: liquida y canjea en una transacción', async () => {
    await payGiftCardOnNewOrder('venue-1', conCombo())
    expect(canjearPremioMock).toHaveBeenCalledTimes(1)
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(900))
    expect(prismaMock.payment.create.mock.calls[0][0].data).toMatchObject({ amount: 900 })
    expect(peticionGuardada()).toEqual({
      rewardId: 'rw-1',
      version: GENERACION,
      sinPartes: [],
      montoCents: 10000,
      metodo: 'PAY_NEW_ORDER',
      resultado: 'CANJEADO',
    })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('combo con un monto menor (la tarjeta no alcanza o un abono a mano): 409 STAMP_COMBO_ONE_PAYMENT, sin débito ni canje', async () => {
    const error = await payGiftCardOnNewOrder('venue-1', conCombo({ amount: D(400) })).catch(e => e)
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_COMBO_ONE_PAYMENT',
      message: 'El premio combo se cobra en un solo pago',
    })
    sinDebito()
    // El canje corrió dentro de la transacción que se deshace con el 409: no queda petición guardada ni premio quemado.
    expect(peticionGuardada()).toBeUndefined()
  })

  describe('el precio cambió entre el carrito y el cobro (montoDelCobroConSaldoEnTx)', () => {
    const tx = prismaMock as any
    const premio = { reward: { parts: PARTES } }
    const cambio = (displayed: number, unit: number) =>
      [{ unitPriceCents: unit, displayedUnitPriceCents: displayed }] as unknown as Parameters<typeof montoDelCobroConSaldoEnTx>[4]
    const ventaDelCombo = { stampRewardId: 'rw-1', stampRewardExpectedDiscount: 10000 } as any

    it('combo con un precio que bajó: liquida el monto nuevo', async () => {
      // La app sumó $950 con la lista vieja; la venta debe $900 tras el premio: se cobra $900.
      const r = await montoDelCobroConSaldoEnTx(tx, 'venue-1', 'order-1', D(950), cambio(10500, 10000), ventaDelCombo, premio)
      expect(r).toEqual(D(900))
    })

    it('combo con un precio que subió: 409 sin débito', async () => {
      await expect(
        montoDelCobroConSaldoEnTx(tx, 'venue-1', 'order-1', D(850), cambio(9500, 10000), ventaDelCombo, premio),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_ONE_PAYMENT' })
    })
  })

  it('premio de una parte con abono: como hoy', async () => {
    premioDe([{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }])
    await payGiftCardOnNewOrder('venue-1', conCombo({ amount: D(400), stampRewardExpectedDiscount: null }))
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(400))
    expect(prismaMock.payment.create).toHaveBeenCalled()
    expect(peticionGuardada()).toBeUndefined()
  })

  it('pay-new-order con sinPartes liquida con el monto parcial', async () => {
    // Sin el Café ($45): el premio descuenta $55 y la venta debe $945.
    cuentaConPremio(55)
    premioDe(PARTES)
    const sinPartes = [{ productId: 'p-cafe' }]
    await payGiftCardOnNewOrder('venue-1', conCombo({ amount: D(945), stampRewardExpectedDiscount: 5500, stampRewardSkipParts: sinPartes }))
    expect(canjearPremioMock.mock.calls[0][4]).toMatchObject({ origen: { sinPartes }, descuentoEsperado: 55 })
    expect(canjearMock.mock.calls[0][1].amount).toEqual(D(945))
    expect(peticionGuardada()).toMatchObject({ sinPartes, montoCents: 5500, metodo: 'PAY_NEW_ORDER', resultado: 'CANJEADO' })
    expect(avisarPremioMock.mock.calls[0][6]).toEqual(sinPartes)
  })

  it('pay-new-order con combo y montoCents null: 409 STAMP_COMBO_ONE_PAYMENT sin débito', async () => {
    const error = await payGiftCardOnNewOrder('venue-1', conCombo({ stampRewardExpectedDiscount: null })).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_ONE_PAYMENT' })
    sinDebito()
  })

  it('otra sinPartes con la misma llave da IDEMPOTENCY_KEY_REUSED', async () => {
    await payGiftCardOnNewOrder('venue-1', conCombo())
    const huella = canjearMock.mock.calls[0][1].operationHash
    jest.clearAllMocks()
    reiniciarSellosParaPruebas()
    // La llave ya tiene su cobro (la ganadora) con la huella del cuerpo SIN «Usar sin …».
    let llamadasPorId = 0
    prismaMock.payment.findUnique.mockImplementation(async (a: any) => {
      if (a?.select?.tenderType)
        return {
          id: 'pay-ganador',
          orderId: 'order-ganadora',
          amount: D(900),
          tipAmount: D(0),
          tenderType: { systemKind: 'GIFT_CARD' },
          order: { orderNumber: 'ORD-G' },
          receipts: [],
        }
      llamadasPorId += 1
      return llamadasPorId === 1 ? null : { id: 'pay-ganador' }
    })
    prismaMock.payment.findFirst.mockResolvedValue({ order: { externalId: `giftpay:${LLAVE}` } })
    prismaMock.giftCardActivity.findMany.mockResolvedValue([
      { giftCardId: 'gc-1', amount: D(900), balanceAfter: D(100), giftCard: { codeLast4: codigo.last4 } },
    ])
    prismaMock.giftCardActivity.findFirst.mockResolvedValue({ operationHash: huella })

    await expect(payGiftCardOnNewOrder('venue-1', conCombo({ stampRewardSkipParts: [{ productId: 'p-cafe' }] }))).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      statusCode: 409,
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(canjearPremioMock).not.toHaveBeenCalled()
    // Y el mismo cuerpo, sí: responde la ganadora.
    llamadasPorId = 0
    await expect(payGiftCardOnNewOrder('venue-1', conCombo())).resolves.toMatchObject({ replay: true })
  })

  it('la huella de un cuerpo viejo no cambia', async () => {
    const { operationHash } = require('@/utils/operationHash')
    // Sin «Usar sin …» (ni la marca de S5) la huella es la de S4 byte por byte: un reintento viejo sigue empatando.
    canjearPremioMock.mockResolvedValue({
      reward: { id: 'rw-1', customerId: 'cus-1', rewardType: 'FIXED_AMOUNT', rewardLabel: '$100', parts: null },
      discountAmount: 100,
      totals: {},
    })
    await payGiftCardOnNewOrder('venue-1', venta({ stampRewardId: 'rw-1', stampRewardExpectedDiscount: 9000 }))
    expect(canjearMock.mock.calls[0][1].operationHash).toBe(
      operationHash({
        items: [{ name: 'Blusa', quantity: 1, unitPrice: 100000 }],
        orderType: 'TAKEOUT',
        customerId: null,
        customerName: null,
        customerPhone: null,
        stampRewardId: 'rw-1',
        discount: 0,
        orderDiscountId: null,
        payLater: null,
        giftCardId: 'gc-1',
        amount: '400.00',
        tip: '0.00',
      }),
    )
  })
})
