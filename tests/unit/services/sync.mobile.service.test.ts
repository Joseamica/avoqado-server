/**
 * Reducer de intents offline (Corte D) — garantías núcleo:
 * 1. Idempotencia: intent repetido devuelve el ack guardado SIN re-aplicar.
 * 2. Determinismo: tipo desconocido / payload inválido → REJECTED estructurado.
 * 3. Identidad local: localOrderId se resuelve dentro del batch y desde BD.
 * 4. Mismas reglas que online: TABLE_SERVICE gating y propiedad de mesa.
 * 5. Carrera de persistencia (P2002) → devuelve el ack del ganador.
 */

import {
  processIntents,
  requiredPermissionForIntent,
  requiredPermissionsForIntent,
  uuidDeLaTpv,
} from '@/services/mobile/sync.mobile.service'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { cardOnlineOrderError } from '@/services/online-ordering/card/guards'
import { MesaAjenaSoloRecuperacion } from '@/services/shared/cuentaCancelada'
import * as tableService from '@/services/tpv/table.tpv.service'
import * as orderTpvService from '@/services/tpv/order.tpv.service'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as promotionService from '@/services/promotions/promotion.service'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'
import * as kitchenPreparation from '@/services/kds/kitchenPreparation.service'
import { pinDeLaCola } from '@/services/mobile/pinDeLaCola'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(),
    posSyncIntent: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    // findMany: ¿existen las dos cuentas de una unión? (aquí, siempre)
    order: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(async (a: any) => a.where.id.in.map((id: string) => ({ id }))),
    },
    // La nota de la cuenta aparte (D75b, CLEAR_TABLE de app vieja); sin nota = como hoy.
    activityLog: { findFirst: jest.fn(async () => null) },
    terminal: { findFirst: jest.fn() },
    shift: { findFirst: jest.fn() },
    payment: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn() },
    // hz:cf2c4372:D4: lo que ya pasó con la llave de una separación (aquí, nada). La cola completa se prueba en `separarEnLaCola.int`.
    separacionDeCuenta: { findUnique: jest.fn(async () => null) },
    orderPromotion: { count: jest.fn() },
    kdsOrder: { findFirst: jest.fn() },
    // hz:6d7988af:D4: el cargo existe en el negocio antes de ir a su recibo (sin él, rechazo como en develop).
    serviceCharge: { findFirst: jest.fn(async () => ({ id: 'sc-1' })) },
    // hz:a3cf9914:D23: el descuento con la lista de lo que veía la caja, igual que el cargo.
    discount: { findFirst: jest.fn(async () => ({ id: 'cortesia-1' })) },
    terminalPaymentRequest: { findFirst: jest.fn() },
    // hz:1c2e2347:D7: el PIN del gerente de «+ Abrir cuenta» (sólo se busca si el intento trae `autorizacion`).
    permissionOverride: { findFirst: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
  },
}))

jest.mock('@/services/tpv/table.tpv.service', () => ({
  assignTable: jest.fn(),
  moveOrderToTable: jest.fn(),
  assignOrderWaiter: jest.fn(),
  clearTable: jest.fn(),
  cadenaDeRondaTardia: jest.fn(),
}))
// La normalización es la REAL: el reconocimiento de una ronda ya guardada usa la misma que escribe (hz:5bda0b30:D3, Codex r3 #1).
jest.mock('@/services/tpv/order.tpv.service', () => ({
  addItemsToOrder: jest.fn(),
  normalizeAddItems: (...args: unknown[]) => jest.requireActual('@/services/tpv/order.tpv.service').normalizeAddItems(...args),
}))
jest.mock('@/services/mobile/order.mobile.service', () => ({
  payCashOrder: jest.fn(),
  applyOrderDiscount: jest.fn(),
  updateOrderDetails: jest.fn(),
  cancelOrder: jest.fn(),
  splitOrderItems: jest.fn(),
  splitOrderBySeat: jest.fn(),
  mergeOrders: jest.fn(),
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  CUENTA_YA_DE_CORTESIA: 'CUENTA_YA_DE_CORTESIA',
}))
jest.mock('@/services/mobile/service-charge.mobile.service', () => ({ applyServiceCharge: jest.fn(), aplicarCargoConRecibo: jest.fn() }))
jest.mock('@/services/mobile/descuentoConRecibo.mobile.service', () => ({
  aplicarDescuentoConRecibo: jest.fn(),
  cortesiaDeCuentaConRecibo: jest.fn(),
}))
jest.mock('@/services/mobile/unirCuentas.mobile.service', () => jest.requireActual('../../__helpers__/unionSinRecibo'))
jest.mock('@/services/promotions/promotion.service', () => ({ applyPromotionToOrder: jest.fn() }))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({ hasFeatureAccess: jest.fn() }))
// Planes libres B2-S2 (Codex b3 r2 #3): el texto del candado nombra el plan que trae la función (por defecto, «Pro» como hoy).
const mockFrase = jest.fn(async (_code: string, _venueId: string | undefined, f: { conPlan: (p: string) => string }) => f.conPlan('Pro'))
jest.mock('@/mcp/planGate', () => ({ fraseDelCandado: (...a: unknown[]) => (mockFrase as any)(...a) }))
jest.mock('@/middlewares/checkTableOwnership.middleware', () => ({
  isTableOwnershipEnforced: jest.fn(),
  staffCanManageAllTables: jest.fn(),
  // Las dos listas de override son datos, no comportamiento: se exponen tal cual para
  // poder afirmar CUÁL monta cada intent (el cobro usa la acotada).
  DEFAULT_OWNERSHIP_OVERRIDES: ['tables:manage-all'],
  PAYMENT_OWNERSHIP_OVERRIDES: ['tables:manage-all', 'tables:pay-any'],
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
const markKitchenTicketMock = jest.fn()
const armarComandasTrasCommitMock = jest.fn()
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  markKitchenTicket: (...a: unknown[]) => markKitchenTicketMock(...a),
  armarComandasTrasCommit: (...a: unknown[]) => armarComandasTrasCommitMock(...a),
}))
const debeMarcarCocinaMock = jest.fn()
jest.mock('@/services/kds/kitchenDisplayStations', () => ({ debeMarcarCocina: (...a: unknown[]) => debeMarcarCocinaMock(...a) }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

// Cierres y borrados de la reserva van condicionados a su turno (plan 2026-10-13-sync-retoma-por-llave): por defecto
// el turno sigue siendo de este request.
beforeEach(() => {
  ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
})

const VENUE = 'venue-1'
const STAFF = 'staff-juan'
/** Lo que la cola le agrega a cada ronda para cobrar el precio que vio el cliente (hz:nube0000:na04be1d). */
const PRECIO_MOSTRADO = { precioMostrado: { horaDeLaVenta: expect.any(Date), llegada: expect.any(Date), staffId: STAFF } }
const DEVICE = 'device-a'

/** Lo que la cola ya contestó, por id local. Ninguno es la llave de una separación: esa consulta (`localRefCreado`) no encuentra nada. */
const yaContestado = (cuentas: Record<string, string>) =>
  (prisma.posSyncIntent.findFirst as jest.Mock).mockImplementation(async ({ where }: any) =>
    where.localRef in cuentas ? { resultJson: { orderId: cuentas[where.localRef] } } : null,
  )

const baseParams = (intents: any[]) => ({
  venueId: VENUE,
  staffId: STAFF,
  deviceId: DEVICE,
  intents,
  authorizeIntent: jest.fn((_intent: any, _permission: string) => true),
})

describe('sync.mobile.service processIntents', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.delete as jest.Mock).mockResolvedValue({})
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(false)
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(null)
  })

  describe('Gate A — HTTP operations stay outside legacy replay', () => {
    const httpRows = [
      { status: 'PROCESSING', ageMs: 0 },
      { status: 'PROCESSING', ageMs: 6 * 60 * 1000 },
      { status: 'RETRY', ageMs: 6 * 60 * 1000 },
      { status: 'ACKED', ageMs: 6 * 60 * 1000 },
      { status: 'REJECTED', ageMs: 6 * 60 * 1000 },
    ]

    it.each([
      { id: 'http:v1:00000000-0000-4000-8000-000000000001', type: 'CLEAR_TABLE', payload: { tableId: 'table-1' } },
      { id: 'legacy-http-type', type: 'HTTP_OP_V1', payload: {} },
    ])('reservedBeforeLookup: $id / $type', async intent => {
      const params = baseParams([{ ...intent, seq: 3 }])

      const acks = await processIntents(params)

      expect(acks).toHaveLength(1)
      expect(acks[0]).toMatchObject({ id: intent.id, status: 'REJECTED', errorCode: 'HTTP_OPERATION_RESERVED' })
      expect(acks[0].result).toBeUndefined()
      expect(prisma.posSyncIntent.findUnique).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.findFirst).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
      expect(params.authorizeIntent).not.toHaveBeenCalled()
      expect(featureAccess.hasFeatureAccess).not.toHaveBeenCalled()
      expect(tableService.clearTable).not.toHaveBeenCalled()
    })

    it.each(httpRows)(
      'HTTP row with malformed legacy key and $status status, age=$ageMs ms never becomes a legacy ack or mutation',
      async ({ status, ageMs }) => {
        ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValueOnce({
          venueId: VENUE,
          deviceId: DEVICE,
          staffId: STAFF,
          type: 'HTTP_OP_V1',
          idempotencyKey: 'malformed-http-key',
          status,
          createdAt: new Date(Date.now() - ageMs),
          localRef: 'http-local-must-not-be-aliased',
          errorCode: 'HTTP_RESULT_MUST_NOT_ESCAPE',
          resultJson: { orderId: 'http-order-must-not-be-aliased' },
        })
        const params = baseParams([{ id: 'malformed-http-key', type: 'CLEAR_TABLE', payload: { tableId: 'table-1' } }])

        const acks = await processIntents(params)

        expect(acks).toHaveLength(1)
        expect(acks[0]).toMatchObject({ id: 'malformed-http-key', status: 'REJECTED', errorCode: 'HTTP_OPERATION_RESERVED' })
        expect(acks[0].result).toBeUndefined()
        expect(prisma.posSyncIntent.findUnique).toHaveBeenCalledTimes(1)
        expect(prisma.posSyncIntent.findFirst).not.toHaveBeenCalled()
        expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
        expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
        expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
        expect(params.authorizeIntent).not.toHaveBeenCalled()
        expect(featureAccess.hasFeatureAccess).not.toHaveBeenCalled()
        expect(tableService.clearTable).not.toHaveBeenCalled()
      },
    )

    it.each(httpRows)(
      'P2002 winner lookup with an HTTP row and $status status, age=$ageMs ms never becomes a legacy ack or mutation',
      async ({ status, ageMs }) => {
        ;(prisma.posSyncIntent.create as jest.Mock).mockRejectedValueOnce({ code: 'P2002' })
        ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({
          venueId: VENUE,
          deviceId: DEVICE,
          staffId: STAFF,
          type: 'HTTP_OP_V1',
          idempotencyKey: 'malformed-http-winner-key',
          status,
          createdAt: new Date(Date.now() - ageMs),
          localRef: 'http-local-must-not-be-aliased',
          errorCode: 'HTTP_RESULT_MUST_NOT_ESCAPE',
          resultJson: { orderId: 'http-order-must-not-be-aliased' },
        })
        const params = baseParams([{ id: 'malformed-http-winner-key', type: 'CLEAR_TABLE', payload: { tableId: 'table-1' } }])

        const acks = await processIntents(params)

        expect(acks).toHaveLength(1)
        expect(acks[0]).toMatchObject({ id: 'malformed-http-winner-key', status: 'REJECTED', errorCode: 'HTTP_OPERATION_RESERVED' })
        expect(acks[0].result).toBeUndefined()
        expect(prisma.posSyncIntent.findUnique).toHaveBeenCalledTimes(2)
        expect(prisma.posSyncIntent.create).toHaveBeenCalledTimes(1)
        expect(prisma.posSyncIntent.findFirst).not.toHaveBeenCalled()
        expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
        expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
        expect(params.authorizeIntent).not.toHaveBeenCalled()
        expect(featureAccess.hasFeatureAccess).not.toHaveBeenCalled()
        expect(tableService.clearTable).not.toHaveBeenCalled()
      },
    )
  })

  it('idempotencia: intent ya procesado devuelve el ack guardado sin re-aplicar', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      status: 'ACKED',
      errorCode: null,
      localRef: 'local-1',
      resultJson: { orderId: 'order-9', localOrderId: 'local-1' },
    })
    const acks = await processIntents(
      baseParams([{ id: 'intent-1', type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-1' } }]),
    )
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ id: 'intent-1', status: 'ACKED', result: { orderId: 'order-9' } })
    expect(tableService.assignTable).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('tipo desconocido → REJECTED UNKNOWN_INTENT_TYPE (cuarentena, no crash)', async () => {
    const acks = await processIntents(baseParams([{ id: 'i2', type: 'TELEPORT', payload: {} }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'UNKNOWN_INTENT_TYPE' })
  })

  it('intent PROCESSING reciente → RETRY sin volver a aplicar el efecto', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      venueId: VENUE,
      idempotencyKey: 'i-processing',
      status: 'PROCESSING',
      createdAt: new Date(),
    })

    const acks = await processIntents(baseParams([{ id: 'i-processing', type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))

    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' })
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('intent PROCESSING abandonado → OUTCOME_UNKNOWN visible sin repetir el efecto', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      venueId: VENUE,
      idempotencyKey: 'i-unknown',
      status: 'PROCESSING',
      createdAt: new Date(Date.now() - 6 * 60 * 1000),
    })

    const acks = await processIntents(baseParams([{ id: 'i-unknown', type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' })
    expect(tableService.assignTable).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' }) }),
    )
  })

  it('carrera dedup/fence: devuelve el pago guardado que apareció después de la primera lectura', async () => {
    const result = { orderId: 'order-9', paymentId: 'payment-1', amount: 100, tipAmount: 0 }
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'ACKED', resultJson: result })
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 5 })

    const [ack] = await processIntents(
      baseParams([{ id: 'same-payment', seq: 5, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 100 } }]),
    )

    expect(ack).toEqual({ id: 'same-payment', status: 'ACKED', errorCode: undefined, result })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('carrera dedup/fence: PROCESSING devuelve RETRY y detiene el siguiente cobro del carril', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'PROCESSING', createdAt: new Date() })
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 5 })

    const acks = await processIntents(
      baseParams([
        { id: 'same-processing', seq: 5, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 100 } },
        { id: 'following-cash', seq: 6, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 100 } },
      ]),
    )

    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ id: 'same-processing', status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('carrera dedup/fence: conserva el rechazo terminal del mismo UUID sin volver a aplicar', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 5 })

    const [ack] = await processIntents(
      baseParams([{ id: 'same-rejected', seq: 5, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 100 } }]),
    )

    expect(ack).toMatchObject({ id: 'same-rejected', status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('carrera dedup/fence: repone la cuenta local del ganador para la ronda que sigue', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'ACKED', localRef: 'local-1', resultJson: { orderId: 'order-9' } })
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValueOnce({ seq: 1 }).mockResolvedValue(null)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ id: 'order-9', total: 1, version: 2 })

    const acks = await processIntents(
      baseParams([
        { id: 'same-opening', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-1' } },
        {
          id: 'next-round',
          seq: 2,
          type: 'ADD_ITEMS',
          payload: { localOrderId: 'local-1', items: [{ quantity: 1, customName: 'Prueba', customUnitPriceCents: 100 }] },
        },
      ]),
    )

    expect(acks.map(x => x.status)).toEqual(['ACKED', 'ACKED'])
    expect(tableService.assignTable).not.toHaveBeenCalled()
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalledWith(
      VENUE,
      'order-9',
      expect.any(Array),
      1,
      true,
      expect.any(Function),
      undefined,
      PRECIO_MOSTRADO,
    )
  })

  it('secuencia ya utilizada por el dispositivo → STALE_DEVICE_SEQUENCE sin ejecutar', async () => {
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 12 })

    const acks = await processIntents(baseParams([{ id: 'i-stale-seq', seq: 12, type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'STALE_DEVICE_SEQUENCE', details: { latestSeq: 12 } })
    expect(tableService.assignTable).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('colisión de secuencia al reservar informa el máximo actual del mismo aparato', async () => {
    ;(prisma.posSyncIntent.findFirst as jest.Mock)
      .mockResolvedValue({ seq: 42 })
      .mockResolvedValueOnce(null) // fence antes de la carrera
      .mockResolvedValueOnce({ idempotencyKey: 'another-intent' })
    ;(prisma.posSyncIntent.create as jest.Mock).mockRejectedValueOnce({ code: 'P2002' })
    const acks = await processIntents(baseParams([{ id: 'race-seq', seq: 12, type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'STALE_DEVICE_SEQUENCE', details: { latestSeq: 42 } })
    expect(prisma.posSyncIntent.findFirst).toHaveBeenLastCalledWith({
      where: { venueId: VENUE, deviceId: DEVICE, seq: { not: null }, type: { not: 'HTTP_OP_V1' } },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    })
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('permiso faltante → REJECTED PERMISSION_DENIED sin aplicar el efecto', async () => {
    const params = baseParams([{ id: 'i-perm', type: 'CANCEL_ORDER', payload: { orderId: 'order-1' } }])
    params.authorizeIntent.mockReturnValue(false)

    const acks = await processIntents(params)

    expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'CANCEL_ORDER' }), 'orders:cancel-unpaid')
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderMobileService.cancelOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'PROCESSING' }) }),
    )
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' }) }),
    )
  })

  it('actor distinto al autenticado → REJECTED ACTOR_MISMATCH', async () => {
    const params = baseParams([
      { id: 'i-actor', type: 'PAY_CASH', staffId: 'staff-otro', payload: { orderId: 'order-1', amountCents: 100 } },
    ])

    const acks = await processIntents(params)

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(params.authorizeIntent).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('timeout transitorio de Prisma → RETRY y conserva el intent sin persistir rechazo', async () => {
    ;(tableService.assignTable as jest.Mock).mockRejectedValue(Object.assign(new Error('pool timeout'), { code: 'P2024' }))

    const acks = await processIntents(
      baseParams([{ id: 'i-retry-db', type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-db' } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'P2024' })
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'PROCESSING' }) }),
    )
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalled()
  })

  it('OPEN_TABLE feliz: delega en assignTable y mapea localOrderId → orderId', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({
      order: { id: 'order-1', orderNumber: 'A-3001', version: 1 },
      isNewOrder: true,
    })
    const acks = await processIntents(
      baseParams([{ id: 'i3', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't1', covers: 2, localOrderId: 'local-A' } }]),
    )
    expect(tableService.assignTable).toHaveBeenCalledWith(VENUE, 't1', STAFF, 2, undefined, expect.any(Function))
    expect(acks[0]).toMatchObject({
      status: 'ACKED',
      result: { orderId: 'order-1', localOrderId: 'local-A', isNewOrder: true },
    })
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ idempotencyKey: 'i3', localRef: 'local-A', status: 'PROCESSING' }) }),
    )
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'ACKED' }) }),
    )
  })

  it('sin TABLE_SERVICE → REJECTED FEATURE_LOCKED (sync no es puerta trasera)', async () => {
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: false })
    const acks = await processIntents(baseParams([{ id: 'i4', type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'FEATURE_LOCKED' })
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  describe('D8 · visitaNueva (la cuenta nueva de una mesa soltada sin red)', () => {
    const abrir = (payload: Record<string, unknown>, createdAtLocal?: number) =>
      processIntents(
        baseParams([
          {
            id: `d8-${Math.random()}`,
            seq: 1,
            type: 'OPEN_TABLE',
            payload: { tableId: 't1', covers: 2, localOrderId: 'local-D8', ...payload },
            ...(createdAtLocal !== undefined ? { createdAtLocal } : {}),
          },
        ]),
      )
    beforeEach(() => {
      ;(tableService.assignTable as jest.Mock).mockResolvedValue({ order: { id: 'order-d8', version: 1 }, isNewOrder: true })
    })

    it('con la hora sin red y visitaNueva=true, viaja como décimo argumento (y el noveno vacío sin propiedad de mesa)', async () => {
      const hora = Date.now() - 60_000
      await abrir({ visitaNueva: true }, hora)
      const args = (tableService.assignTable as jest.Mock).mock.calls[0]
      expect(args).toHaveLength(10)
      expect(args[7]).toEqual(new Date(hora))
      expect(args[8]).toBeUndefined()
      expect(args[9]).toBe(true)
    })

    it('sin visitaNueva (o con otro valor que no sea true), la llamada de D51 con ocho argumentos, como hoy', async () => {
      const hora = Date.now() - 60_000
      for (const valor of [undefined, false, 'true', 1, null]) {
        ;(tableService.assignTable as jest.Mock).mockClear()
        await abrir(valor === undefined ? {} : { visitaNueva: valor }, hora)
        expect((tableService.assignTable as jest.Mock).mock.calls[0]).toHaveLength(8)
      }
    })

    it('sin la hora sin red, la llamada de hoy (seis argumentos) aunque diga visitaNueva', async () => {
      await abrir({ visitaNueva: true })
      expect(tableService.assignTable).toHaveBeenCalledWith(VENUE, 't1', STAFF, 2, undefined, expect.any(Function))
    })
  })

  it('batch OPEN_TABLE + ADD_ITEMS: el segundo resuelve el orderId del primero y usa la versión ACTUAL del server', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({
      order: { id: 'order-2', orderNumber: 'A-4001', version: 1 },
      isNewOrder: true,
    })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 7, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ version: 8, total: 150.0 })

    const acks = await processIntents(
      baseParams([
        { id: 'i5', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't2', localOrderId: 'local-B' } },
        { id: 'i6', seq: 2, type: 'ADD_ITEMS', payload: { localOrderId: 'local-B', items: [{ productId: 'p1', quantity: 2 }] } },
      ]),
    )
    // externalId determinista inyectado por el reducer para idempotencia de ronda.
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalledWith(
      VENUE,
      'order-2',
      [{ productId: 'p1', quantity: 2, externalId: 'sync:i6:0' }],
      7,
      true,
      expect.any(Function),
      undefined,
      PRECIO_MOSTRADO,
    )
    expect(acks[1]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-2', version: 8 } })
  })

  // D7 «Anular producto», decisión 1 = A acotada (founder por delegación, 20-nov): en una ronda sólo vale `sync:<id del intent>:<n>`.
  it('decisión 1 de D7: la llave de las apps pasa intacta; otra forma (espacios, propia, de otra ronda) se reemplaza por la de la ronda', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 7, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ version: 8, total: 150.0 })

    await processIntents(
      baseParams([
        {
          id: 'r-uno',
          type: 'ADD_ITEMS',
          payload: {
            orderId: 'order-1',
            items: [
              { productId: 'p1', quantity: 1, externalId: 'sync:r-uno:0' },
              { productId: 'p1', quantity: 1, externalId: ' cafe-1 ' },
              { productId: 'p1', quantity: 1, externalId: 'sync:otra-ronda:2' },
              { productId: 'p1', quantity: 1, externalId: '   ' },
            ],
          },
        },
      ]),
    )

    const enviados = (orderTpvService.addItemsToOrder as jest.Mock).mock.calls[0][2].map((it: any) => it.externalId)
    expect(enviados).toEqual(['sync:r-uno:0', 'sync:r-uno:1', 'sync:r-uno:2', 'sync:r-uno:3'])
  })

  it.each(['APPLY_DISCOUNT', 'ADD_ITEMS'])('%s pendiente sobre cuenta anulada queda REJECTED, nunca RETRY', async type => {
    const error = new BadRequestError('Esta cuenta está cancelada, abre una nueva.', 'ORDER_CANCELLED_NO_EDIT')
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5, status: 'PENDING' })
    if (type === 'APPLY_DISCOUNT') (orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(error)
    else (orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValueOnce(error)
    const payload =
      type === 'APPLY_DISCOUNT'
        ? { orderId: 'order-1', discountId: 'disc-1' }
        : { orderId: 'order-1', items: [{ productId: 'p1', quantity: 1 }] }
    const [ack] = await processIntents(baseParams([{ id: `cancelled-${type}`, type, payload }]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_CANCELLED_NO_EDIT' })
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED' }) }),
    )
  })

  it('VERSION_CONFLICT en ADD_ITEMS → RETRY (no se pierde), corta el batch, no persiste', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5, status: 'PENDING' })
    const conflict: any = new Error('La orden cambió en otro dispositivo')
    conflict.code = 'VERSION_CONFLICT'
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValue(conflict)

    const acks = await processIntents(
      baseParams([
        { id: 'iA', seq: 1, type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [{ productId: 'p1', quantity: 1 }] } },
        { id: 'iB', seq: 2, type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [{ productId: 'p2', quantity: 1 }] } },
      ]),
    )
    // El primero es RETRY; el batch se corta ANTES del segundo (FIFO).
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ id: 'iA', status: 'RETRY', errorCode: 'VERSION_CONFLICT' })
    // La reserva se elimina: un próximo replay lo re-drive.
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalledWith({
      where: { venueId: VENUE, idempotencyKey: 'iA', status: 'PROCESSING', createdAt: expect.any(Date), resultJson: expect.anything() },
    })
  })

  it('el batch se ordena por seq (defensivo): OPEN_TABLE antes que su ADD_ITEMS aunque lleguen invertidos', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({ order: { id: 'order-9', version: 1 }, isNewOrder: true })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ version: 2, total: 50 })
    // Llegan INVERTIDOS: ADD_ITEMS (seq 2) primero, OPEN_TABLE (seq 1) después.
    const acks = await processIntents(
      baseParams([
        { id: 'iItems', seq: 2, type: 'ADD_ITEMS', payload: { localOrderId: 'local-Z', items: [{ productId: 'p1', quantity: 1 }] } },
        { id: 'iOpen', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-Z' } },
      ]),
    )
    // El OPEN_TABLE se aplicó PRIMERO (por seq), así el ADD_ITEMS resolvió su orderId.
    expect(acks.find(a => a.id === 'iOpen')?.status).toBe('ACKED')
    expect(acks.find(a => a.id === 'iItems')?.status).toBe('ACKED')
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalled()
  })

  it('ADD_ITEMS en request separado resuelve localOrderId desde PosSyncIntent', async () => {
    yaContestado({ 'local-C': 'order-3' })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ version: 3, total: 80 })

    const acks = await processIntents(
      baseParams([{ id: 'i7', type: 'ADD_ITEMS', payload: { localOrderId: 'local-C', items: [{ productId: 'p2', quantity: 1 }] } }]),
    )
    expect(prisma.posSyncIntent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: VENUE, localRef: 'local-C', status: 'ACKED', type: { notIn: ['HTTP_OP_V1', 'CLEAR_TABLE'] } },
      }),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-3' } })
  })

  // 🔴 R2-6 (founder 3-oct: el dinero capturado nunca se rechaza ni se pierde): el PAY_CASH es dinero que YA está en el cajón. Si un
  // encargado pasó la mesa a otro mesero mientras el aparato estaba sin red, la propiedad de mesa no lo rechaza: se registra con su
  // autor real y la marca de la mesa ajena (rastro en ActivityLog). Antes: REJECTED y el dinero fuera del sistema.
  it('🔴 R2-6: PAY_CASH en una mesa que reasignaron ⇒ ACKED, payCashOrder con el autor real y la mesa ajena', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-8', orderNumber: 'A-8', digitalReceipt: null })
    const acks = await processIntents(baseParams([{ id: 'i8', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 10000 } }]))
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-8' } })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-4',
      expect.objectContaining({
        staffId: STAFF,
        idempotencyKey: 'i8',
        isOfflineReplay: true,
        mesaAjena: { ownerId: 'staff-otro', ownerName: 'Juan Pérez' },
      }),
    )
  })

  it.each([7255, undefined])('PAY_CASH conserva presencia o ausencia de cashRetainedCents (%s)', async retained => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-r',
      orderNumber: 'A-9',
      digitalReceipt: null,
      amount: 6000,
      tipAmount: 1255,
      ...(retained !== undefined ? { cashRetainedCents: retained } : {}),
    })
    const acks = await processIntents(baseParams([{ id: 'i-ret', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 6000 } }]))

    expect(acks[0].status).toBe('ACKED')
    if (retained !== undefined) expect(acks[0].result).toHaveProperty('cashRetainedCents', 7255)
    else expect(acks[0].result).not.toHaveProperty('cashRetainedCents')
  })

  // 🔴 R3-1 (Codex r2, P2): $0 + $0 NO es dinero capturado. Con la cuenta de Beto en $0 (descuento del 100 %), Ana cerraba su mesa
  // con un PAY_CASH de $0. El pase de R2-6 sólo vale con importe + propina > 0; el $0 en mesa ajena conserva el rechazo de antes.
  it('🔴 R3-1: PAY_CASH de $0 + $0 en mesa ajena ⇒ REJECTED TABLE_OWNED_BY_OTHER, sin tocar payCashOrder', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })
    const acks = await processIntents(baseParams([{ id: 'i8z', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('R3-1: PAY_CASH de $0 + $0 en la mesa PROPIA sigue cerrando la cuenta', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: STAFF, servedBy: null })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-0', orderNumber: 'A-0', digitalReceipt: null })
    const acks = await processIntents(baseParams([{ id: 'i8p', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-0' } })
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].mesaAjena).toBeUndefined()
  })

  it('R3-1: el reintento de $0 cuya llave YA tiene pago se contesta idempotente aunque hoy la mesa sea ajena (como antes)', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue({ orderId: 'order-4', status: 'COMPLETED', type: 'REGULAR' })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-0-viejo',
      orderNumber: 'A-0',
      digitalReceipt: null,
    })
    const acks = await processIntents(baseParams([{ id: 'i8r', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-0-viejo' } })
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].mesaAjena).toBeUndefined()
    // 🔴 R5-1 (Codex r4): pasa SÓLO a recuperar ese cobro; si lo borran antes de que payCashOrder lo relea, no se crea otro.
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].soloRecuperarPago).toEqual({
      ownerId: 'staff-otro',
      ownerName: 'otro mesero',
    })
  })

  // Pedidos en línea fase 2 (T8): el 409 de las guardas de tarjeta es un rechazo de NEGOCIO permanente, nunca RETRY.
  it('la cola sin red PAY_CASH sobre un pedido de tarjeta queda REJECTED ONLINE_ORDER_PAID_BY_CARD, no RETRY', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValueOnce(cardOnlineOrderError())
    const acks = await processIntents(
      baseParams([{ id: 'i-card', type: 'PAY_CASH', payload: { orderId: 'order-web', amountCents: 25000 } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ONLINE_ORDER_PAID_BY_CARD' })
  })

  it('la cola sin red APPLY_DISCOUNT sobre un pedido de tarjeta sin cobrar queda REJECTED, no RETRY', async () => {
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new ConflictError('Este pedido se pagó con tarjeta en línea por un total fijo; no se puede modificar.', 'ONLINE_ORDER_PAID_BY_CARD'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-card-d', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-web', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ONLINE_ORDER_PAID_BY_CARD' })
  })

  it('🔴 R5-1: el cobro de la llave desapareció antes de que payCashOrder lo releyera ⇒ REJECTED TABLE_OWNED_BY_OTHER (no se crea otro)', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue({ orderId: 'order-4', status: 'COMPLETED', type: 'REGULAR' })
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(
      new MesaAjenaSoloRecuperacion({ ownerId: 'staff-otro', ownerName: 'otro mesero' }),
    )
    const acks = await processIntents(baseParams([{ id: 'i8d', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
  })

  it.each([
    ['un intento FAILED', { orderId: 'order-4', status: 'FAILED', type: 'REGULAR' }],
    ['una devolución', { orderId: 'order-4', status: 'COMPLETED', type: 'REFUND' }],
    ['un cobro de OTRA orden', { orderId: 'order-otra', status: 'COMPLETED', type: 'REGULAR' }],
  ])('🔴 R5-2: $0 en mesa ajena cuya llave es de %s ⇒ REJECTED TABLE_OWNED_BY_OTHER, sin tocar payCashOrder', async (_caso, pago) => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(pago)
    const acks = await processIntents(baseParams([{ id: 'i8f', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  // 🔴 R6-3 (Codex r5 #3): la revisión de mesa del reducer va antes del candado del cobro; con la regla encendida, el reducer le pasa a
  // payCashOrder la MISMA regla (overrides de cobro) para repetirla bajo el candado.
  it('🔴 R6-3: con la regla encendida, PAY_CASH le pasa a payCashOrder `propiedadDeMesa` con el autor y los overrides de COBRO', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: STAFF, servedBy: null })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-6', orderNumber: 'A-6', digitalReceipt: null })
    await processIntents(baseParams([{ id: 'i6p', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0 } }]))
    const marca = (orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].propiedadDeMesa
    expect(marca.userId).toBe(STAFF)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(true)
    await expect(marca.puedeCobrarAjena()).resolves.toBe(true)
    expect(tableOwnership.staffCanManageAllTables).toHaveBeenLastCalledWith(STAFF, VENUE, undefined, undefined, [
      'tables:manage-all',
      'tables:pay-any',
    ])
  })

  it('R6-3: con la regla apagada no hay marca (nada que revisar bajo el candado)', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-7', orderNumber: 'A-7', digitalReceipt: null })
    await processIntents(baseParams([{ id: 'i6a', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 10000 } }]))
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].propiedadDeMesa).toBeUndefined()
  })

  describe('Permisos 4e-5 (hz:1c2e2347:D7) · PAY_CASH en la mesa de otro mesero con el PIN del gerente', () => {
    const buscarPin = prisma.permissionOverride.findFirst as jest.Mock
    const cobro = (id: string, amountCents: number) => ({ id, type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents } })

    beforeEach(() => {
      ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv-mesero' })
      ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-pin', orderNumber: 'A-4', digitalReceipt: null })
      buscarPin.mockReset().mockResolvedValue({ id: 'pin-1' })
    })
    afterEach(() => {
      buscarPin.mockReset()
      ;(prisma.staffVenue.findFirst as jest.Mock).mockReset()
    })

    it.each([
      ['con dinero', 10000],
      ['de $0', 0],
    ])('%s: se registra como si la mesa fuera suya, también bajo el candado', async (_que, centavos) => {
      const acks = await processIntents(baseParams([cobro('i-pin', centavos)]))
      expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-pin' } })
      const enviado = (orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]
      expect([enviado.mesaAjena, enviado.soloRecuperarPago]).toEqual([undefined, undefined])
      ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(false)
      const permiso = (tableOwnership.staffCanManageAllTables as jest.Mock).mock.calls.length
      await expect(enviado.propiedadDeMesa.puedeCobrarAjena()).resolves.toBe(true)
      // Con la cuenta bloqueada ya no se pregunta nada: ni el permiso ni el PIN.
      expect([(tableOwnership.staffCanManageAllTables as jest.Mock).mock.calls.length, buscarPin.mock.calls.length]).toEqual([permiso, 1])
      expect(buscarPin).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            venueId: VENUE,
            permission: 'tables:pay-any',
            operationKey: 'cuenta:cobrar-ajena:order-4',
            requestedById: 'sv-mesero',
          }),
        }),
      )
    })

    it('su ronda tardía cayó en una cuenta aparte: se busca el PIN de la cuenta que recibe el cobro, no el de la que nombra', async () => {
      const aparte = { tableId: 't1', servedById: 'staff-otro', servedBy: null, paymentStatus: 'PAID' }
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue(aparte)
      ;(tableService.cadenaDeRondaTardia as jest.Mock).mockResolvedValueOnce([{ id: 'order-aparte' }])
      buscarPin.mockImplementation(async ({ where }: any) =>
        where.operationKey === 'cuenta:cobrar-ajena:order-4' ? { id: 'pin-1' } : null,
      )
      await processIntents(baseParams([cobro('i-pin-aparte', 10000)]))
      expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
        VENUE,
        'order-aparte',
        expect.objectContaining({ mesaAjena: { ownerId: 'staff-otro', ownerName: 'otro mesero' } }),
      )
    })

    it('la mesa propia no paga la consulta', async () => {
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: STAFF, servedBy: null })
      await processIntents(baseParams([cobro('i-pin-propia', 10000)]))
      expect(buscarPin).not.toHaveBeenCalled()
    })

    describe.each([
      ['con su código', Object.assign(new Error('sin base'), { code: 'P1001' }), 'P1001'],
      ['sin ningún código (la base se reinicia)', new Error('terminating connection'), 'INTENT_RESERVATION_FAILED'],
    ])('la base falla al buscarlo, %s: RETRY, nunca a revisión', (_que, falla, errorCode) => {
      const reintenta = { status: 'RETRY', errorCode, message: 'No se pudo reservar la operación de forma segura. Reintenta.' }

      it.each([
        ['el PIN', () => buscarPin.mockRejectedValue(falla)],
        ['quién lo pidió', () => (prisma.staffVenue.findFirst as jest.Mock).mockRejectedValue(falla)],
      ])('antes de cobrar, al leer %s: sin tocar payCashOrder', async (_lectura, romper) => {
        romper()
        const acks = await processIntents(baseParams([cobro('i-pin-base', 10000)]))
        expect(acks[0]).toEqual({ id: 'i-pin-base', ...reintenta })
        expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
      })

      it('bajo el candado, porque la mesa cambió de dueño en ese momento', async () => {
        ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: STAFF, servedBy: null })
        ;(orderMobileService.payCashOrder as jest.Mock).mockImplementation((_venue, _cuenta, input) =>
          input.propiedadDeMesa.puedeCobrarAjena(),
        )
        buscarPin.mockRejectedValue(falla)
        const acks = await processIntents(baseParams([cobro('i-pin-candado', 10000)]))
        expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
        expect(acks[0]).toEqual({ id: 'i-pin-candado', ...reintenta })
      })
    })
  })

  it('PAY_CASH en mesa propia o con override ⇒ sin marca de mesa ajena', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-8b', orderNumber: 'A-8', digitalReceipt: null })
    await processIntents(baseParams([{ id: 'i8b', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 10000 } }]))
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].mesaAjena).toBeUndefined()
  })

  it('PAY_CASH feliz delega en payCashOrder con centavos y staff', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-1',
      orderNumber: 'A-5001',
      digitalReceipt: { accessKey: 'k', receiptUrl: 'u', autofacturaAvailable: false },
    })
    const acks = await processIntents(
      baseParams([{ id: 'i9', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 25000, tipCents: 2500 } }]),
    )
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-5',
      expect.objectContaining({
        amount: 25000,
        tip: 2500,
        staffId: STAFF,
        idempotencyKey: 'i9',
        // 🔑 Una venta que viene de la cola YA ocurrió: se honra la revisión del tender
        // que el cajero tenía enfrente al cobrar, no la vigente hoy.
        isOfflineReplay: true,
      }),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-1' } })
  })

  it.each([0, undefined])('PAY_CASH zero with tip=%s delegates the zero-balance guard and is ACKED', async tipCents => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-0', orderNumber: 'A-0', digitalReceipt: null })
    const acks = await processIntents(
      baseParams([{ id: 'zero-cash', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 0, tipCents } }]),
    )

    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-5',
      expect.objectContaining({ amount: 0, tip: 0, staffId: STAFF, idempotencyKey: 'zero-cash', isOfflineReplay: true }),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-5', paymentId: 'pay-0' } })
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'ACKED', errorCode: null }) }),
    )
  })

  // D5 (mesas40, 14-oct): ni la nota larga ni el efectivo gigante son motivo de cuarentena. La cola reproduce algo que
  // YA ocurrió: la nota pasa entera (el server no la recorta, D5 v5) y el importe se conserva exacto.
  it('D5: ADD_ITEMS con una nota de 10,038 caracteres ⇒ ACKED (el reducer la pasa; nunca la rechaza)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ version: 4, total: 50 })
    const notaLarga = 'a'.repeat(499) + '🌮' + 'b'.repeat(9_537)

    const acks = await processIntents(
      baseParams([
        {
          id: 'nota-larga',
          seq: 1,
          type: 'ADD_ITEMS',
          payload: { orderId: 'order-1', items: [{ productId: 'p1', quantity: 1, notes: notaLarga }] },
        },
      ]),
    )

    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-1' } })
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalledWith(
      VENUE,
      'order-1',
      [expect.objectContaining({ productId: 'p1', notes: notaLarga })],
      3,
      true,
      expect.any(Function),
      undefined,
      PRECIO_MOSTRADO,
    )
  })

  it('D5: PAY_CASH gigante ⇒ ACKED con el importe EXACTO (ni se recorta ni se rechaza)', async () => {
    const GIGANTE = 999_999_999_999
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-gigante',
      orderNumber: 'A-9',
      digitalReceipt: null,
      amount: 9000,
      tipAmount: 0,
      changeCents: GIGANTE - 9000,
      method: 'CASH',
    })

    const acks = await processIntents(
      baseParams([{ id: 'cash-gigante', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: GIGANTE } }]),
    )

    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-5',
      expect.objectContaining({ amount: GIGANTE, idempotencyKey: 'cash-gigante', isOfflineReplay: true }),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-gigante', amount: 9000, changeCents: GIGANTE - 9000 } })
  })

  it('PAY_CASH zero on an outstanding balance stays REJECTED with the payCashOrder reason', async () => {
    const message = 'Esta cuenta debe 50.00. Un cobro en $0 sólo cierra cuentas cortesiadas al 100%.'
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(new BadRequestError(message))
    const acks = await processIntents(
      baseParams([{ id: 'zero-outstanding', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 0, tipCents: 0 } }]),
    )

    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'BUSINESS_RULE', message })
    expect(acks[0].result).toBeUndefined()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'BUSINESS_RULE' }) }),
    )
  })

  // 🔴 R4-3 (Codex r3, P2 E): una propina sola ($0 + $50) es dinero real que YA está en el cajón; HTTP la registra y el reducer la
  // rechazaba con INVALID_PAYLOAD (antes de este cambio, esta prueba fijaba ese rechazo). Ahora se registra como en HTTP.
  it('🔴 R4-3: PAY_CASH de $0 con propina positiva ⇒ ACKED, payCashOrder con importe 0 y la propina', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-tip', orderNumber: 'A-0', digitalReceipt: null })
    const acks = await processIntents(
      baseParams([{ id: 'zero-with-tip', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 0, tipCents: 500 } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-tip' } })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-5',
      expect.objectContaining({ amount: 0, tip: 500, idempotencyKey: 'zero-with-tip', isOfflineReplay: true }),
    )
  })

  it.each([
    ['propina de texto', '500'],
    ['fracción de centavo que se guarda en $0', 0.4],
  ])('R4-3: PAY_CASH de $0 con %s sigue INVALID_PAYLOAD (la propina sola se valida como en HTTP)', async (_caso, tipCents) => {
    const acks = await processIntents(
      baseParams([{ id: 'zero-tip-invalid', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 0, tipCents } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('R4-3: la propina sola en mesa ajena es dinero capturado ⇒ ACKED con la marca de la mesa ajena', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-tip-ajena',
      orderNumber: 'A-0',
      digitalReceipt: null,
    })
    const acks = await processIntents(
      baseParams([{ id: 'tip-ajena', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0, tipCents: 5000 } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-tip-ajena' } })
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]).toMatchObject({
      amount: 0,
      tip: 5000,
      mesaAjena: { ownerId: 'staff-otro', ownerName: 'Juan Pérez' },
    })
  })

  // 🔴 R4-4 (Codex r3, P2 E): una fracción de centavo pasaba la guarda «dinero > 0» de la mesa ajena y se guarda $0.00. La positividad
  // se mide en centavos enteros, como se guarda.
  it('🔴 R4-4: PAY_CASH de 0.001 ¢ en mesa ajena cuenta como $0 ⇒ REJECTED TABLE_OWNED_BY_OTHER, sin tocar payCashOrder', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })
    const acks = await processIntents(
      baseParams([{ id: 'fraccion', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 0.001, tipCents: 0.4 } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('R4-4: PAY_CASH de 1 ¢ en mesa ajena sí es dinero ⇒ ACKED con la marca de la mesa ajena', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 't1', servedById: 'staff-otro', servedBy: null })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-1c', orderNumber: 'A-1', digitalReceipt: null })
    const acks = await processIntents(baseParams([{ id: 'un-centavo', type: 'PAY_CASH', payload: { orderId: 'order-4', amountCents: 1 } }]))

    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { paymentId: 'pay-1c' } })
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2].mesaAjena).toEqual({
      ownerId: 'staff-otro',
      ownerName: 'otro mesero',
    })
  })

  it.each([false, '', ' ', [], '0'])('PAY_CASH coercion-only zero amount=%j stays INVALID_PAYLOAD', async amountCents => {
    const acks = await processIntents(baseParams([{ id: 'coerced-zero', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents } }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it.each([null, false, '0', []])('PAY_CASH numeric zero with non-numeric tip=%j stays INVALID_PAYLOAD', async tipCents => {
    const acks = await processIntents(
      baseParams([{ id: 'zero-coerced-tip', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 0, tipCents } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('PAY_CASH preserves legacy positive amount and tip coercion', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'legacy-positive', orderNumber: 'A-1' })
    const acks = await processIntents(
      baseParams([{ id: 'positive-coercion', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: '100', tipCents: '0' } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(VENUE, 'order-5', expect.objectContaining({ amount: 100, tip: 0 }))
  })

  it.each([
    { name: 'negative amount', payload: { orderId: 'order-5', amountCents: -100 } },
    { name: 'missing order', payload: { amountCents: 0, tipCents: 0 } },
    { name: 'missing amount', payload: { orderId: 'order-5' } },
    { name: 'non-numeric amount', payload: { orderId: 'order-5', amountCents: 'invalid' } },
    { name: 'infinite amount', payload: { orderId: 'order-5', amountCents: Infinity } },
    { name: 'negative infinite amount', payload: { orderId: 'order-5', amountCents: -Infinity } },
  ])('PAY_CASH $name stays INVALID_PAYLOAD without recording a payment', async ({ payload }) => {
    const acks = await processIntents(baseParams([{ id: 'invalid-cash', type: 'PAY_CASH', payload }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('🔴 PAY_CASH reenvía el tipo de pago del catálogo (antes lo TIRABA y aterrizaba como efectivo)', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-2', orderNumber: 'A-2' })

    await processIntents(
      baseParams([
        {
          id: 'i10',
          type: 'PAY_CASH',
          payload: { orderId: 'order-6', amountCents: 15000, tenderTypeId: 'tt-uber', tenderRevision: 3 },
        },
      ]),
    )

    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-6',
      expect.objectContaining({ tenderTypeId: 'tt-uber', tenderRevision: 3, isOfflineReplay: true }),
    )
  })

  it('PAY_CASH rechaza tenderTypeId sin revisión (referencia incompleta)', async () => {
    const acks = await processIntents(
      baseParams([{ id: 'i11', type: 'PAY_CASH', payload: { orderId: 'order-7', amountCents: 100, tenderTypeId: 'tt-x' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('PAY_CASH rechaza method y tenderTypeId juntos (ambigüedad de dinero)', async () => {
    const acks = await processIntents(
      baseParams([
        {
          id: 'i12',
          type: 'PAY_CASH',
          payload: { orderId: 'order-8', amountCents: 100, method: 'CASH', tenderTypeId: 'tt-x', tenderRevision: 1 },
        },
      ]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('PAY_CASH rechaza propina NEGATIVA (el reducer se saltaba el guard HTTP)', async () => {
    const acks = await processIntents(
      baseParams([{ id: 'i13', type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 1000, tipCents: -500 } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('🔴 PAY_CASH propaga importe, cambio y saldo autoritativos al ack offline', async () => {
    // El ack se arma A MANO, así que no hereda los campos nuevos de la respuesta
    // de payCashOrder. Sin esto, el contrato nuevo NO existe justo en el flujo
    // que este trabajo arregla: venta de mostrador de $100, se abona $40 sin red,
    // el intent se reproduce al reconectar, y el ack llega sin saldo → el POS
    // vuelve a adivinar los $60 con aritmética local del carrito.
    //
    // ADITIVO: no cambia la forma del ack ni sus tres estados
    // (`.claude/rules/offline-first-y-hub-lan.md` §2.2), sólo agrega campos.
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-parcial',
      orderNumber: 'A-5003',
      digitalReceipt: null,
      amount: 3500,
      tipAmount: 500,
      changeCents: 1000,
      method: 'CASH',
      remainingBalanceCents: 6000,
      orderPaymentStatus: 'PARTIAL',
      orderTotalCents: 10000,
      totalPaidCents: 4000,
    })
    const acks = await processIntents(baseParams([{ id: 'i9c', type: 'PAY_CASH', payload: { orderId: 'order-6', amountCents: 4000 } }]))
    expect(acks[0]).toMatchObject({
      status: 'ACKED',
      result: {
        paymentId: 'pay-parcial',
        amount: 3500,
        tipAmount: 500,
        changeCents: 1000,
        method: 'CASH',
        remainingBalanceCents: 6000,
        orderPaymentStatus: 'PARTIAL',
        orderTotalCents: 10000,
        totalPaidCents: 4000,
      },
    })
  })

  it('PAY_CASH omite el saldo en el ack cuando el server no lo pudo resolver', async () => {
    // Espejo de "ausente es honesto, cero es mentira": si payCashOrder no
    // devolvió saldo, el ack tampoco lo inventa.
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({
      paymentId: 'pay-sin-saldo',
      orderNumber: 'A-5004',
      digitalReceipt: null,
    })
    const acks = await processIntents(baseParams([{ id: 'i9d', type: 'PAY_CASH', payload: { orderId: 'order-7', amountCents: 4000 } }]))
    expect(acks[0].status).toBe('ACKED')
    expect(acks[0].result).not.toHaveProperty('remainingBalanceCents')
    expect(acks[0].result).not.toHaveProperty('orderPaymentStatus')
  })

  it('PAY_CASH con tarjeta de terminal ajena conserva el método al reproducirse', async () => {
    // Sin esto, un cobro con terminal externa hecho SIN RED se replay-earía
    // como efectivo y el corte pediría dinero que nunca entró al cajón.
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-2', orderNumber: 'A-5002' })
    await processIntents(
      baseParams([
        {
          id: 'i9b',
          type: 'PAY_CASH',
          payload: { orderId: 'order-5', amountCents: 10000, method: 'DEBIT_CARD', externalSource: 'Clip' },
        },
      ]),
    )
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-5',
      expect.objectContaining({ method: 'DEBIT_CARD', externalSource: 'Clip' }),
    )
  })

  it('PAY_CASH con método inválido → REJECTED, no se cobra nada', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockClear()
    const acks = await processIntents(
      baseParams([{ id: 'i9c', type: 'PAY_CASH', payload: { orderId: 'order-5', amountCents: 100, method: 'BITCOIN' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('rechazo de negocio del delegado → REJECTED, nunca excepción del batch', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(new Error('La orden ya está pagada'))
    const acks = await processIntents(baseParams([{ id: 'i10', type: 'PAY_CASH', payload: { orderId: 'order-6', amountCents: 100 } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', message: 'La orden ya está pagada' })
  })

  it('APPLY_DISCOUNT delega con orderId resuelto y devuelve versión fresca', async () => {
    yaContestado({ 'local-D': 'order-10' })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    const acks = await processIntents(
      baseParams([{ id: 'i12', type: 'APPLY_DISCOUNT', payload: { localOrderId: 'local-D', discountId: 'disc-1' } }]),
    )
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      'disc-1',
      STAFF,
      true,
      {},
      {},
      { enLaCola: true, horaDelToque: expect.any(Date) },
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-10', version: 4 } })
  })

  // ─── hz:a3cf9914:D15 y D23 · con la lista de lo que veía la caja, el descuento pasa por el recibo de SU toque ───
  // El recibo, los cruces con el POST y «otro toque» los prueba la integración con base real (mobileWriters.atomic, «una cortesía por
  // toque»); aquí, lo que la cola le pide al recibo y cómo traduce su desenlace.
  const TABLETA = '3F2C9A10-7B4D-4E5F-8A61-0C1D2E3F4A5B'
  const reciboDelDescuento = () =>
    jest.requireMock('@/services/mobile/descuentoConRecibo.mobile.service').aplicarDescuentoConRecibo as jest.Mock
  const cortesiaEncolada = (id: string, baseItemIds: string[] = ['item-a']) =>
    processIntents({
      ...baseParams([{ id, type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'cortesia-1', baseItemIds } }]),
      deviceId: TABLETA,
    })
  const reciboDeLaCortesia = () =>
    jest.requireMock('@/services/mobile/descuentoConRecibo.mobile.service').cortesiaDeCuentaConRecibo as jest.Mock
  const APLICADA = { kind: 'TERMINAL', appliedNow: true, envelope: { outcome: 'APPLIED' } }
  const reciboNo = (rejection: Record<string, unknown>) => ({
    kind: 'TERMINAL',
    appliedNow: false,
    envelope: { outcome: 'REJECTED', rejection },
  })

  it.each([
    ['los renglones que veía, sin repetidos', ['item-a', 'sync:i-ronda:0', 'item-a'], ['item-a', 'sync:i-ronda:0']],
    // Codex r1 #1: vacía = la caja no veía productos (no regala nada), no «sin lista».
    ['una lista VACÍA', [], []],
  ])('🔴 D15 + D23: le pide a su recibo %s, con la llave de SU toque', async (_caso, baseItemIds, baseDeLaCola) => {
    reciboDelDescuento().mockResolvedValueOnce({ kind: 'TERMINAL', appliedNow: true, envelope: { outcome: 'APPLIED' } })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 6 })
    const acks = await cortesiaEncolada('9B1D2C3E-4F50-4A61-8B72-9C0D1E2F3A4B', baseItemIds)
    expect(reciboDelDescuento()).toHaveBeenCalledWith({
      venueId: VENUE,
      orderId: 'order-10',
      discountId: 'cortesia-1',
      staffId: STAFF,
      operation: { version: 1, id: '9b1d2c3e-4f50-4a61-8b72-9c0d1e2f3a4b', deviceId: TABLETA.toLowerCase() },
      puedeRegalar: true,
      aprobacion: {},
      motivo: {},
      opciones: { enLaCola: true, horaDelToque: expect.any(Date), baseDeLaCola },
      cola: { soloSusMesas: false },
    })
    expect(orderMobileService.applyOrderDiscount).not.toHaveBeenCalled()
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-10', version: 6 } })
  })

  it('D15: la cortesía encolada cuyos renglones ya no están ⇒ REJECTED visible (negocio), nunca RETRY', async () => {
    const message = 'Los productos de la cortesía ya no están en la cuenta'
    reciboDelDescuento().mockResolvedValueOnce(reciboNo({ status: 400, code: 'BUSINESS_RULE', message }))
    expect((await cortesiaEncolada('i-d15-r'))[0]).toMatchObject({ id: 'i-d15-r', status: 'REJECTED', message })
  })

  it('🔴 D23: la cola decidió que no quedaba nada pendiente ⇒ ACKED, sin «por revisar»: es lo único que da por hecho sin escribir', async () => {
    reciboDelDescuento().mockResolvedValueOnce(reciboNo({ status: 400, code: 'DESCUENTO_SIN_PENDIENTE', message: 'x' }))
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5 })
    expect((await cortesiaEncolada('i-d23-ya'))[0]).toEqual({
      id: 'i-d23-ya',
      status: 'ACKED',
      result: { orderId: 'order-10', version: 5 },
    })
  })

  it.each(['DESCUENTO_YA_APLICADO', 'DESCUENTO_SIN_IMPORTE', 'CUENTA_YA_DE_CORTESIA', 'CUENTA_CON_ABONO', 'DESCUENTO_COMPRA_MINIMA'])(
    '🔴 D23 (Codex r6 #2): el «no» que contestó su POST (%s) y se perdió ⇒ se dice tal cual, sin volver a mirar la cuenta',
    async code => {
      reciboDelDescuento().mockResolvedValueOnce(reciboNo({ status: 400, code, message: 'lo que dijo el POST' }))
      expect((await cortesiaEncolada('i-d23-no'))[0]).toEqual({
        id: 'i-d23-no',
        status: 'REJECTED',
        errorCode: code,
        message: 'lo que dijo el POST',
      })
      expect(prisma.order.findFirst).not.toHaveBeenCalled()
    },
  )

  it('🔴 D23: el recibo no puede decir todavía (sigue en curso o la base falló) ⇒ RETRY, nunca a revisión', async () => {
    reciboDelDescuento().mockResolvedValueOnce({ kind: 'RETRY', code: 'OPERATION_OUTCOME_PENDING' })
    expect((await cortesiaEncolada('i-d23-rt'))[0]).toMatchObject({ status: 'RETRY', errorCode: 'OPERATION_OUTCOME_PENDING' })
  })

  it('🔴 D23: un descuento que ya no existe ⇒ REJECTED antes de llamar al recibo (su RETRY frenaría la cola)', async () => {
    ;(prisma.discount.findFirst as jest.Mock).mockResolvedValueOnce(null)
    expect((await cortesiaEncolada('i-d23-nx'))[0]).toEqual({
      id: 'i-d23-nx',
      status: 'REJECTED',
      errorCode: 'BUSINESS_RULE',
      message: 'Descuento no encontrado',
    })
    expect(prisma.discount.findFirst).toHaveBeenCalledWith({ where: { id: 'cortesia-1', venueId: VENUE }, select: { id: true } })
    expect(reciboDelDescuento()).not.toHaveBeenCalled()
  })

  it('🔴 D23: con lista, la mesa la revisa el recibo con la cuenta apartada (soloSusMesas), no antes', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(false)
    reciboDelDescuento().mockResolvedValueOnce({ kind: 'TERMINAL', appliedNow: true, envelope: { outcome: 'APPLIED' } })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1 })
    await cortesiaEncolada('i-d23-ms')
    expect(reciboDelDescuento()).toHaveBeenCalledWith(expect.objectContaining({ cola: { soloSusMesas: true } }))
    const llamada = reciboDelDescuento().mock.invocationCallOrder[0]
    expect((prisma.order.findFirst as jest.Mock).mock.invocationCallOrder.every(o => o > llamada)).toBe(true)
  })

  it.each([
    ['sin el campo', {}],
    ['con null', { baseItemIds: null }],
  ])('D15 (Codex código r1 #4): «sin lista» (%s) es lo de siempre: el servicio no recibe baseDeLaCola', async (_caso, extra) => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 6 })
    const acks = await processIntents(
      baseParams([{ id: 'i-d15-n', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'cortesia-1', ...extra } }]),
    )
    expect((orderMobileService.applyOrderDiscount as jest.Mock).mock.calls[0][7]).toEqual({
      enLaCola: true,
      horaDelToque: expect.any(Date),
    })
    expect(acks[0]).toMatchObject({ status: 'ACKED' })
  })

  it.each([
    ['no es lista', 'item-a'],
    ['un renglón vacío', ['item-a', '  ']],
    ['un renglón que no es texto', ['item-a', 7]],
    ['más del tope', Array.from({ length: 501 }, (_, k) => `item-${k}`)],
  ])('D15: APPLY_DISCOUNT con baseItemIds mal formado (%s) queda REJECTED sin tocar la cuenta', async (_caso, baseItemIds) => {
    const acks = await processIntents(
      baseParams([{ id: 'i-d15-x', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'cortesia-1', baseItemIds } }]),
    )
    expect(orderMobileService.applyOrderDiscount).not.toHaveBeenCalled()
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('🔴 hz:6d7988af:D3: APPLY_DISCOUNT de un descuento que YA está en la cuenta (el POST entró y se perdió la respuesta) → ACKED, sin franja', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5 })
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('Ese descuento ya está aplicado a la cuenta', 'DESCUENTO_YA_APLICADO'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-d3', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toEqual({ id: 'i12-d3', status: 'ACKED', result: { orderId: 'order-10', version: 5 } })
  })

  it('🔴 hz:a3cf9914:D18 (publicación, apps viejas #2): un % que al reproducirse no rebaja nada (cuenta de puros combos) → ACKED, sin franja', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5 })
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('El descuento "Diez" no rebaja nada en esta cuenta, así que no se aplicó', 'DESCUENTO_SIN_IMPORTE'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-d18', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toEqual({ id: 'i12-d18', status: 'ACKED', result: { orderId: 'order-10', version: 5 } })
  })

  it('🔴 Codex r4 #6: SIN lista (apps de hoy), «todo ya era cortesía» sigue REJECTED como siempre: el descuento del catálogo no entró', async () => {
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('La cuenta no tiene productos por dar de cortesía', 'CUENTA_YA_DE_CORTESIA'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-r46', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'cortesia-1' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', message: 'La cuenta no tiene productos por dar de cortesía' })
  })

  it('hz:6d7988af:D3 (control): cualquier otro 400 del descuento de la cola sigue REJECTED', async () => {
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('No se puede descontar una orden ya pagada'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-d3b', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', message: 'No se puede descontar una orden ya pagada' })
  })

  // ─── hz:6d7988af:D4 · un registro por toque: el reenvío del cargo pasa por el MISMO recibo que el POST de ese toque ───
  // El recibo, los cruces con el POST, «Quitar» y la mesa con el candado los prueba la integración con base real
  // (mobileWriters.atomic, «reenvío por la cola de un cargo»); aquí, lo que la cola le pide al recibo y cómo traduce su desenlace.
  const ANDROID = '3F2C9A10-7B4D-4E5F-8A61-0C1D2E3F4A5B'
  const reenvioDelCargo = (id: string, deviceId = ANDROID) =>
    processIntents({
      ...baseParams([{ id, type: 'APPLY_SERVICE_CHARGE', payload: { orderId: 'order-10', serviceChargeId: 'sc-1' } }]),
      deviceId,
    })
  const conRecibo = () => jest.requireMock('@/services/mobile/service-charge.mobile.service').aplicarCargoConRecibo as jest.Mock
  const aplicado = { kind: 'TERMINAL', appliedNow: true, envelope: { outcome: 'APPLIED' } }

  it('🔴 hz:6d7988af:D4: el reenvío lleva la llave de su POST (el id del intent y el UUID del aparato de ANDROID) y contesta ACKED con la versión de hoy', async () => {
    conRecibo().mockResolvedValueOnce(aplicado)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 7 })
    const acks = await reenvioDelCargo('9B1D2C3E-4F50-4A61-8B72-9C0D1E2F3A4B')
    expect(conRecibo()).toHaveBeenCalledWith({
      venueId: VENUE,
      orderId: 'order-10',
      serviceChargeId: 'sc-1',
      staffId: STAFF,
      operation: { version: 1, id: '9b1d2c3e-4f50-4a61-8b72-9c0d1e2f3a4b', deviceId: ANDROID.toLowerCase() },
      cola: { soloSusMesas: false },
    })
    expect(acks[0]).toEqual({ id: '9B1D2C3E-4F50-4A61-8B72-9C0D1E2F3A4B', status: 'ACKED', result: { orderId: 'order-10', version: 7 } })
  })

  it('🔴 hz:6d7988af:D4 (Codex r4 #3): la TPV encola con su serial y su llave lleva el UUID de ese serial ⇒ el MISMO aparato', async () => {
    expect(uuidDeLaTpv('2841548624')).toBe('5e949710-21e0-3a21-865c-782701a1b2a0') // = UUID.nameUUIDFromBytes de Java (medido)
    conRecibo().mockResolvedValueOnce(aplicado)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2 })
    await reenvioDelCargo('7C1E0F2A-3B4D-4E5F-9A60-1B2C3D4E5F60', '2841548624')
    expect(conRecibo()).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: { version: 1, id: '7c1e0f2a-3b4d-4e5f-9a60-1b2c3d4e5f60', deviceId: '5e949710-21e0-3a21-865c-782701a1b2a0' },
      }),
    )
  })

  it('🔴 hz:6d7988af:D4: el recibo dice «rechazado» ⇒ el MISMO rechazo, con su código, su texto y sus detalles', async () => {
    conRecibo().mockResolvedValueOnce({
      kind: 'TERMINAL',
      appliedNow: false,
      envelope: {
        outcome: 'REJECTED',
        rejection: { status: 409, code: 'ORDER_MOVED', message: 'Esa cuenta cambió de lugar', details: { orderIds: ['order-11'] } },
      },
    })
    const acks = await reenvioDelCargo('i12-d4rj')
    expect(acks[0]).toEqual({
      id: 'i12-d4rj',
      status: 'REJECTED',
      errorCode: 'ORDER_MOVED',
      message: 'Esa cuenta cambió de lugar',
      details: { orderIds: ['order-11'] },
    })
  })

  it('🔴 hz:6d7988af:D4: el recibo no puede decir todavía (sigue en curso o la base falló) ⇒ RETRY y la reserva se libera; nunca a revisión', async () => {
    conRecibo().mockResolvedValueOnce({ kind: 'RETRY', code: 'OPERATION_OUTCOME_PENDING' })
    const acks = await reenvioDelCargo('i12-d4rt')
    expect(acks[0]).toMatchObject({ id: 'i12-d4rt', status: 'RETRY', errorCode: 'OPERATION_OUTCOME_PENDING' })
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ venueId: VENUE, idempotencyKey: 'i12-d4rt', status: 'PROCESSING' }),
    })
  })

  it('hz:6d7988af:D4: un error del recibo sale como siempre: el de dominio (la llave es de otra persona) REJECTED; el pasajero RETRY', async () => {
    conRecibo().mockRejectedValueOnce(new ConflictError('La identidad de operación pertenece a otra persona', 'HTTP_OPERATION_CONFLICT'))
    expect((await reenvioDelCargo('i12-d4cf'))[0]).toMatchObject({ status: 'REJECTED', errorCode: 'HTTP_OPERATION_CONFLICT' })
    conRecibo().mockRejectedValueOnce(Object.assign(new Error('Transaction already closed: timeout'), { code: 'P2028' }))
    expect((await reenvioDelCargo('i12-d4tr'))[0]).toMatchObject({ status: 'RETRY' })
  })

  it.each([
    ['la regla de mesas está apagada', false, false, false],
    ['la regla aplica y no puede con todas las mesas', true, false, true],
    ['la regla aplica pero puede con todas las mesas', true, true, false],
  ])(
    '🔴 hz:6d7988af:D4 (Codex r6 #2): %s ⇒ soloSusMesas = %s/%s → %s; la mesa la lee el recibo con la cuenta apartada',
    async (_caso, regla, todas, soloSusMesas) => {
      ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(regla)
      ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(todas)
      conRecibo().mockResolvedValueOnce(aplicado)
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1 })
      await reenvioDelCargo('i12-d4ms')
      expect(conRecibo()).toHaveBeenCalledWith(expect.objectContaining({ cola: { soloSusMesas } }))
      // Ya no se revisa afuera (antes del candado): ninguna lectura de la cuenta antes del recibo.
      if (regla)
        expect(tableOwnership.staffCanManageAllTables).toHaveBeenCalledWith(STAFF, VENUE, undefined, undefined, ['tables:manage-all'])
      expect((prisma.order.findFirst as jest.Mock).mock.invocationCallOrder.every(o => o > conRecibo().mock.invocationCallOrder[0])).toBe(
        true,
      )
    },
  )

  it('🔴 hz:6d7988af:D4 (Codex r7 #5): un id que no es UUID (hasta 64) va al recibo con un UUID fijo derivado: cabe en la llave y no frena la cola', async () => {
    const largo = 'x'.repeat(64)
    conRecibo().mockResolvedValue(aplicado)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1 })
    await reenvioDelCargo(largo)
    await reenvioDelCargo(largo)
    await reenvioDelCargo('otro-id')
    const ids = conRecibo().mock.calls.map(([p]) => p.operation.id as string)
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(('http:v1:' + ids[0]).length).toBeLessThanOrEqual(64)
    expect(ids[1]).toBe(ids[0]) // el mismo intent, la misma llave
    expect(ids[2]).not.toBe(ids[0])
  })

  it('🔴 hz:6d7988af:D4: un cargo que no existe en el negocio se rechaza como en develop, sin llamar al recibo (su RETRY frenaría la cola)', async () => {
    ;(prisma.serviceCharge.findFirst as jest.Mock).mockResolvedValueOnce(null)
    const acks = await reenvioDelCargo('i12-d4nx')
    expect(prisma.serviceCharge.findFirst).toHaveBeenCalledWith({ where: { id: 'sc-1', venueId: VENUE }, select: { id: true } })
    expect(conRecibo()).not.toHaveBeenCalled()
    expect(acks[0]).toEqual({ id: 'i12-d4nx', status: 'REJECTED', errorCode: 'BUSINESS_RULE', message: 'Cobro por servicio no encontrado' })
  })

  it('🔴 hz:6d7988af:D4: la reserva del cargo nace retomable y sin huella (si el servidor se cae, al retomarla contesta el recibo)', async () => {
    conRecibo().mockResolvedValueOnce(aplicado)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1 })
    await reenvioDelCargo('i12-d4mk')
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ idempotencyKey: 'i12-d4mk', resultJson: { protocolo: 'huella-v1', retomable: true } }),
    })
  })

  it('7133e3: APPLY_DISCOUNT con `manual` delega el descuento manual con SU llave, el motivo y la marca de la cola', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5 })
    const llave = '6f1c2a3b-4d5e-4f60-8a71-9b0c1d2e3f40'
    const params = baseParams([
      {
        id: 'i-manual',
        type: 'APPLY_DISCOUNT',
        payload: { orderId: 'order-10', manual: { type: 'FIXED_AMOUNT', value: 20, name: 'Amigo', llave }, reason: 'Queja' },
      },
    ])
    params.authorizeIntent.mockImplementation((_intent: any, permission: string) => permission !== 'orders:comp')
    const acks = await processIntents(params)
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      { type: 'FIXED_AMOUNT', value: 20, name: 'Amigo', llave },
      STAFF,
      false,
      undefined,
      { reason: 'Queja' },
      { enLaCola: true },
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED' })
  })

  it.each([
    ['sin llave', { type: 'PERCENTAGE', value: 10 }],
    ['% arriba de 100', { type: 'PERCENTAGE', value: 150, llave: '6f1c2a3b-4d5e-4f60-8a71-9b0c1d2e3f40' }],
    ['tipo COMP', { type: 'COMP', value: 1, llave: '6f1c2a3b-4d5e-4f60-8a71-9b0c1d2e3f40' }],
  ])('7133e3: APPLY_DISCOUNT con un manual inválido (%s) queda REJECTED sin tocar la cuenta', async (_caso, manual) => {
    const acks = await processIntents(baseParams([{ id: 'i-manual-x', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', manual } }]))
    expect(orderMobileService.applyOrderDiscount).not.toHaveBeenCalled()
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('D1: APPLY_DISCOUNT le pasa al servicio si quien encoló tiene orders:comp (sin él, falso)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    const params = baseParams([{ id: 'i12-d1', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-1' } }])
    params.authorizeIntent.mockImplementation((_intent: any, permission: string) => permission !== 'orders:comp')
    await processIntents(params)
    expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'APPLY_DISCOUNT' }), 'orders:comp')
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      'disc-1',
      STAFF,
      false,
      {},
      {},
      { enLaCola: true, horaDelToque: expect.any(Date) },
    )
  })

  // D13-B (hz:a3cf9914:D13): la cortesía del catálogo sin tope es «Cortesía en la cuenta»; sus rechazos (ya no hay platillos por
  // regalar, la cuenta tiene abono) son de negocio y quedan en cuarentena visible, nunca RETRY (cortaría el FIFO para siempre).
  it.each(['La cuenta no tiene productos por dar de cortesía', 'No se puede descontar una orden ya pagada'])(
    'D13-B: APPLY_DISCOUNT de una cortesía que el servicio rechaza (%s) ⇒ REJECTED con la causa',
    async message => {
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
      const { BadRequestError } = jest.requireActual('@/errors/AppError')
      ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(new BadRequestError(message))
      const acks = await processIntents(
        baseParams([{ id: 'i-d13b', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-comp' } }]),
      )
      expect(acks[0]).toEqual({ id: 'i-d13b', status: 'REJECTED', errorCode: 'BUSINESS_RULE', message })
    },
  )

  it('D4: APPLY_DISCOUNT le pasa la aprobación sólo si quien encoló tiene tpv-orders:discount (sin él, nada: el servicio falla cerrado)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    const params = baseParams([{ id: 'i12-d4', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-gerente' } }])
    params.authorizeIntent.mockImplementation((_intent: any, permission: string) => permission !== 'tpv-orders:discount')
    await processIntents(params)
    expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'APPLY_DISCOUNT' }), 'tpv-orders:discount')
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      'disc-gerente',
      STAFF,
      true,
      undefined,
      {},
      { enLaCola: true, horaDelToque: expect.any(Date) },
    )
  })

  it('f998c8: APPLY_DISCOUNT pasa el motivo y comentario del payload, recortados (uno viejo sin motivo entra igual)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    await processIntents(
      baseParams([
        {
          id: 'i12-motivo',
          type: 'APPLY_DISCOUNT',
          payload: { orderId: 'order-10', discountId: 'disc-1', reason: ' Queja del cliente ', reasonComment: 'tardó' },
        },
      ]),
    )
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      'disc-1',
      STAFF,
      true,
      {},
      {
        reason: 'Queja del cliente',
        reasonComment: 'tardó',
      },
      // D19 (encargo 01765a): lo que reproduce la cola no se rechaza por el tope de usos.
      { enLaCola: true, horaDelToque: expect.any(Date) },
    )
  })

  it('🔴 hz:a3cf9914:D17: APPLY_DISCOUNT le pasa al servicio la hora en que la mesa lo dio (la de la cola), para medir el vencimiento ahí', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    const hace10Min = Date.now() - 10 * 60_000
    await processIntents(
      baseParams([
        { id: 'i12-d17', type: 'APPLY_DISCOUNT', createdAtLocal: hace10Min, payload: { orderId: 'order-10', discountId: 'disc-1' } },
      ]),
    )
    expect(orderMobileService.applyOrderDiscount).toHaveBeenCalledWith(
      VENUE,
      'order-10',
      'disc-1',
      STAFF,
      true,
      {},
      {},
      {
        enLaCola: true,
        horaDelToque: new Date(hace10Min),
      },
    )
  })

  it.each([
    ['sin hora (app vieja)', undefined],
    ['hora del futuro (reloj adelantado)', Date.now() + 60 * 60_000],
    ['hora de hace más de 24 h', Date.now() - 25 * 60 * 60_000],
  ])('D17 (y Codex r1 #2): APPLY_DISCOUNT %s se mide a la LLEGADA de la petición, no al procesar', async (_caso, createdAtLocal) => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 4 })
    const antes = Date.now()
    await processIntents(
      baseParams([{ id: 'i12-d17b', type: 'APPLY_DISCOUNT', createdAtLocal, payload: { orderId: 'order-10', discountId: 'disc-1' } }]),
    )
    const opciones = (orderMobileService.applyOrderDiscount as jest.Mock).mock.calls[0][7]
    expect(opciones).toEqual({ enLaCola: true, horaDelToque: expect.any(Date) })
    // Sin contexto de petición, la llegada es «ahora»: nunca la hora del aparato descartada.
    expect(opciones.horaDelToque.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('D4: el 403 de aprobación en APPLY_DISCOUNT queda REJECTED (cuarentena visible), nunca RETRY', async () => {
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new ForbiddenError('Este descuento necesita la aprobación de un gerente (permiso «Aplicar descuentos en TPV»).', 'PERMISSION_DENIED'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-d4b', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-gerente' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
  })

  it('D4: una caída de base al aplicar el descuento queda RETRY, nunca 403 ni REJECTED', async () => {
    const caida: any = new Error("Can't reach database server")
    caida.code = 'P1001'
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(caida)
    const acks = await processIntents(
      baseParams([{ id: 'i12-d4c', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-gerente' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'RETRY' })
  })

  it('D1: el 403 de cortesía en APPLY_DISCOUNT queda REJECTED, nunca RETRY', async () => {
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i12-d1b', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-10', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
  })

  it('MOVE_ORDER a mesa que se ocupó mientras tanto → REJECTED de negocio, no crash', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1, tableId: 't1', servedById: STAFF })
    const tableService = jest.requireMock('@/services/tpv/table.tpv.service')
    ;(tableService.moveOrderToTable as jest.Mock).mockRejectedValue(new Error('La mesa destino está ocupada'))
    const acks = await processIntents(
      baseParams([{ id: 'i13', type: 'MOVE_ORDER', payload: { orderId: 'order-11', targetTableId: 't9' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', message: 'La mesa destino está ocupada' })
  })

  // hz:dcc82294:D6: el POST sí entró y se perdió la respuesta; la cola lo repite y lo que pedía ya es cierto.
  it('🔴 hz:dcc82294:D6: MOVE_ORDER a la mesa donde la cuenta YA está → ACKED, sin operación por revisar', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, tableId: 't9', servedById: STAFF })
    ;(tableService.moveOrderToTable as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('La cuenta ya está en esa mesa', 'CUENTA_YA_EN_ESA_MESA'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-mover-d6', type: 'MOVE_ORDER', payload: { orderId: 'order-11', targetTableId: 't9' } }]),
    )
    expect(acks[0]).toEqual({ id: 'i-mover-d6', status: 'ACKED', result: { orderId: 'order-11', version: 3 } })
  })

  it('🔴 hz:dcc82294:D6: SPLIT_BY_SEAT de una cuenta que YA quedó con un solo asiento → ACKED sin cuentas nuevas', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, tableId: 't1', servedById: STAFF })
    ;(orderMobileService.splitOrderBySeat as jest.Mock).mockRejectedValueOnce(
      new BadRequestError('Se necesitan al menos dos asientos con productos para dividir por puesto', 'CUENTA_YA_POR_PUESTO'),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-puesto-d6', type: 'SPLIT_BY_SEAT', payload: { orderId: 'order-70', seatLocalOrderIds: { '2': 'local-s2' } } }]),
    )
    expect(acks[0]).toEqual({ id: 'i-puesto-d6', status: 'ACKED', result: { orderId: 'order-70', created: [] } })
  })

  it('CLEAR_TABLE de mesa ajena con propiedad encendida → TABLE_OWNED_BY_OTHER', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })
    const acks = await processIntents(baseParams([{ id: 'i14', type: 'CLEAR_TABLE', payload: { tableId: 't1' } }]))
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
  })

  // hz:00e03653:D9: liberar mesas sin red era lo que más salía como «Sistema» en la Bitácora.
  it('CLEAR_TABLE libera a nombre de quien la liberó', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    const params = baseParams([{ id: 'i-libera', type: 'CLEAR_TABLE', payload: { tableId: 't1' } }])
    expect((await processIntents(params))[0]).toMatchObject({ status: 'ACKED' })
    expect(tableService.clearTable).toHaveBeenCalledWith(params.venueId, 't1', params.staffId)
  })

  // hz:95925cb6:D16 (Codex r2 #4): el mesero le pasó su mesa a Ana, el POST entró y se perdió la respuesta. La cola la repetía y chocaba
  // con su propio cambio: «Solo Ana puede modificar esta mesa».
  it.each([
    ['staff-ana', 'ACKED'],
    ['staff-luis', 'REJECTED'],
  ])('🔴 ASSIGN_ORDER repetida a Ana con la cuenta ya de %s, propiedad encendida → %s, sin reasignar', async (duena, status) => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(false)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      status: 'CONFIRMED',
      version: 4,
      servedById: duena,
      servedBy: { firstName: 'Ana', lastName: '' },
    })
    const [ack] = await processIntents(
      baseParams([{ id: 'i-asigna', type: 'ASSIGN_ORDER', payload: { orderId: 'order-11', staffId: 'staff-ana' } }]),
    )
    expect(ack).toMatchObject({ status })
    expect(tableService.assignOrderWaiter).not.toHaveBeenCalled()
  })

  // 🔴 Caso #4 de la auditoría de permisos de piso: con la propiedad de mesa encendida
  // el CAJERO no podía liquidar una mesa abierta por un mesero. El override acotado
  // `tables:pay-any` exime SÓLO al cobro — y el reducer offline tiene que montar el
  // mismo, o el cajero cobraría con red y no sin ella.
  it('PAY_CASH evalúa la propiedad con el override de COBRO (tables:pay-any), no con el default', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })

    await processIntents(baseParams([{ id: 'i-pay-ajena', type: 'PAY_CASH', payload: { orderId: 'order-99', amountCents: 1000 } }]))

    expect(tableOwnership.staffCanManageAllTables).toHaveBeenCalledWith(STAFF, VENUE, undefined, undefined, [
      'tables:manage-all',
      'tables:pay-any',
    ])
  })

  it('🔴 los intents que EDITAN la mesa ajena siguen con el override default', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-otro',
      servedBy: { firstName: 'Juan', lastName: 'Pérez' },
    })

    reciboDeLaCortesia().mockResolvedValueOnce(APLICADA)
    await processIntents(baseParams([{ id: 'i-comp-ajena', type: 'COMP_ORDER', payload: { orderId: 'order-98', reason: 'x' } }]))

    expect(tableOwnership.staffCanManageAllTables).toHaveBeenCalledWith(STAFF, VENUE, undefined, undefined, ['tables:manage-all'])
  })

  it('CANCEL_ORDER cuya transacción agota su tiempo (P2028) → RETRY: un lock ocupado es transitorio, no cuarentena', async () => {
    // Revisión 11-sep: `cancelOrder` ahora corre en una transacción interactiva bajo el lock de la orden; si el pool está
    // saturado al reproducir la cola, Prisma lanza P2028. Antes el mismo caso era P2024 y se reintentaba.
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Transaction API error: Unable to start a transaction in the given time.'), { code: 'P2028' }),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-cancel-p2028', type: 'CANCEL_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'P2028' })
  })

  it('🔴 hz:95925cb6:D15: COMP_ORDER de una cuenta en la que todo YA es cortesía (el POST entró y se perdió la respuesta) → ACKED, sin franja', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    reciboDeLaCortesia().mockResolvedValueOnce(
      reciboNo({ status: 400, code: 'CUENTA_YA_DE_CORTESIA', message: 'La cuenta no tiene productos por dar de cortesía' }),
    )
    const acks = await processIntents(baseParams([{ id: 'i-comp-d15', type: 'COMP_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]))
    expect(acks[0]).toEqual({ id: 'i-comp-d15', status: 'ACKED', result: { orderId: 'order-12', version: 2 } })
  })

  it('hz:95925cb6:D15 (control): COMP_ORDER de una cuenta sin productos, o ya pagada, sigue REJECTED', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    for (const mensaje of ['La cuenta no tiene productos por dar de cortesía', 'No se puede dar cortesía en una orden ya pagada']) {
      reciboDeLaCortesia().mockResolvedValueOnce(reciboNo({ status: 400, code: 'OPERATION_REJECTED', message: mensaje }))
      const acks = await processIntents(
        baseParams([{ id: `i-comp-${mensaje.length}`, type: 'COMP_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]),
      )
      expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'BUSINESS_RULE', message: mensaje })
    }
  })

  describe('Permisos 4e-5 (hz:1c2e2347:D7) · COMP_ORDER con los renglones que veía la caja', () => {
    const subir = (extra: Record<string, unknown>) =>
      processIntents({
        ...baseParams([{ id: TOQUE, type: 'COMP_ORDER', payload: { orderId: 'order-12', reason: 'x', ...extra } }]),
        deviceId: TABLETA,
      })
    const TOQUE = '9B1D2C3E-4F50-4A61-8B72-9C0D1E2F3A4B'
    // hz:552def0b:D1: con la llave de SU toque, la misma que el POST de la terminal.
    const pedido = {
      venueId: VENUE,
      orderId: 'order-12',
      reason: 'x',
      staffId: STAFF,
      operation: { version: 1, id: TOQUE.toLowerCase(), deviceId: TABLETA.toLowerCase() },
      cola: { soloSusMesas: false },
    }
    beforeEach(() => (prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF }))

    it.each([
      ['con la lista, sin repetidos', { baseItemIds: ['a', 'sync:i:0', 'a'] }, { ...pedido, soloRenglones: ['a', 'sync:i:0'] }],
      ['con la lista vacía (la caja no veía nada)', { baseItemIds: [] }, { ...pedido, soloRenglones: [] }],
      ['sin la lista (apps viejas y la TPV): regala todo, como hoy', {}, pedido],
      ['con null, igual que sin ella', { baseItemIds: null }, pedido],
    ])('%s', async (_caso, extra, llega) => {
      reciboDeLaCortesia().mockResolvedValueOnce(APLICADA)
      const acks = await subir(extra)
      expect(reciboDeLaCortesia().mock.calls).toEqual([[llega]])
      expect(acks[0]).toMatchObject({ status: 'ACKED' })
    })

    it.each([
      ['no es lista', 'a'],
      ['un renglón vacío', ['a', '  ']],
      ['un renglón que no es texto', ['a', 7]],
      ['más de 500', Array.from({ length: 501 }, (_, k) => `r-${k}`)],
    ])('mal formada (%s): REJECTED, sin tocar la cuenta', async (_caso, baseItemIds) => {
      const acks = await subir({ baseItemIds })
      expect(reciboDeLaCortesia()).not.toHaveBeenCalled()
      expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: 'COMP_ORDER: baseItemIds inválido' })
    })
  })

  // B2c (control de regresión): un transitorio de la transacción (P2028) sale del recibo como «no se decidió nada» y queda en RETRY.
  it('control — COMP_ORDER cuyo recibo no pudo decidir → RETRY, nunca cuarentena', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    reciboDeLaCortesia().mockResolvedValueOnce({ kind: 'RETRY', code: 'OPERATION_OUTCOME_PENDING' })
    const acks = await processIntents(
      baseParams([{ id: 'i-comp-p2028', type: 'COMP_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'OPERATION_OUTCOME_PENDING' })
  })

  // B2 (control de regresión — pasan hoy: los servicios están mockeados y no ven la sincronización de repartos). Un error
  // transitorio de base que salga del escritor llega aquí tal cual y queda en RETRY; el sabotaje «P2028 ⇒ rechazo
  // permanente» lo cazan `mobileWriters.atomic.test.ts` («…propaga el P2028…») y `repartoDescuentoTx.test.ts`.
  it('control — APPLY_DISCOUNT cuyo escritor truena con P2028 (p. ej. al sincronizar repartos) → RETRY, nunca cuarentena', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Transaction API error'), { code: 'P2028' }),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-desc-p2028', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-12', discountId: 'disc-1' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'P2028' })
  })

  it('control — ADD_ITEMS cuyo escritor truena con P2034 (conflicto de transacción) → RETRY, nunca cuarentena', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' }),
    )
    const acks = await processIntents(
      baseParams([{ id: 'i-add-p2034', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [{ productId: 'p1', quantity: 1 }] } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'RETRY', errorCode: 'P2034' })
  })

  // Auditoría Fable 11-sep (P3-4): un CANCEL_ORDER o MERGE_ORDERS bloqueado por un cobro de terminal vivo va a
  // cuarentena CON el `requestId` que lo bloquea (aditivo). Sin `details`, el POS no sabía qué cobro esperar.
  it('CANCEL_ORDER bloqueado por un cobro vivo → REJECTED con errorCode y details (requestId)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(
      new ConflictError('Hay un cobro en curso', 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE', { requestId: 'REQ-VIVO' }),
    )
    const acks = await processIntents(baseParams([{ id: 'i-cancel-vivo', type: 'CANCEL_ORDER', payload: { orderId: 'order-12' } }]))
    expect(acks[0]).toEqual({
      id: 'i-cancel-vivo',
      status: 'REJECTED',
      errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      message: 'Hay un cobro en curso',
      details: { requestId: 'REQ-VIVO' },
    })
  })

  // hz:bfdfe409:D1 (Codex r7 #1 de la publicación; la cortesía lanza este 409 desde D3): un descuento o una cortesía hechos sin red que llegan mientras la terminal
  // cobra esa cuenta ESPERAN (RETRY) en vez de ir a cuarentena: el cobro termina solo en segundos y al reintentar entra o choca
  // con el abono. Si el cobro lleva 5 min o más sin cerrar, cuarentena como antes (no frena el carril del aparato para siempre).
  describe('cobro de terminal en curso: el descuento y la cortesía esperan', () => {
    const cobroVivo = () => new ConflictError('Hay un cobro en curso', 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE', { requestId: 'REQ-VIVO' })
    const casos = [
      {
        type: 'APPLY_DISCOUNT',
        escritor: () => orderMobileService.applyOrderDiscount as jest.Mock,
        payload: { orderId: 'order-12', discountId: 'disc-1' },
      },
      { type: 'COMP_ORDER', escritor: reciboDeLaCortesia, payload: { orderId: 'order-12', reason: 'x' } },
      // D3 (Codex r5 #5): la ronda y los comensales también esperan.
      {
        type: 'ADD_ITEMS',
        escritor: () => orderTpvService.addItemsToOrder as jest.Mock,
        payload: { orderId: 'order-12', items: [{ quantity: 1, customName: 'Prueba', customUnitPriceCents: 100 }] },
      },
      {
        type: 'UPDATE_DETAILS',
        escritor: () => orderMobileService.updateOrderDetails as jest.Mock,
        payload: { orderId: 'order-12', covers: 3 },
      },
    ]
    beforeEach(() => {
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    })

    it.each(casos)('$type con un cobro de hace 30 s → RETRY, sin cuarentena', async ({ type, escritor, payload }) => {
      escritor().mockRejectedValueOnce(cobroVivo())
      ;(prisma.terminalPaymentRequest.findFirst as jest.Mock).mockResolvedValueOnce({ createdAt: new Date(Date.now() - 30_000) })
      const [ack] = await processIntents(baseParams([{ id: `i-espera-${type}`, type, payload }]))
      expect(ack).toMatchObject({
        status: 'RETRY',
        errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
        details: { requestId: 'REQ-VIVO' },
      })
      expect(prisma.terminalPaymentRequest.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { requestId: 'REQ-VIVO', venueId: VENUE } }),
      )
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED' }) }),
      )
    })

    it.each(casos)('$type con un cobro de hace 5 min → REJECTED, como antes', async ({ type, escritor, payload }) => {
      escritor().mockRejectedValueOnce(cobroVivo())
      ;(prisma.terminalPaymentRequest.findFirst as jest.Mock).mockResolvedValueOnce({ createdAt: new Date(Date.now() - 5 * 60_000) })
      const [ack] = await processIntents(baseParams([{ id: `i-vieja-${type}`, type, payload }]))
      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    })

    it('sin la solicitud (no se encontró) → REJECTED, como antes', async () => {
      ;(orderMobileService.applyOrderDiscount as jest.Mock).mockRejectedValueOnce(cobroVivo())
      ;(prisma.terminalPaymentRequest.findFirst as jest.Mock).mockResolvedValueOnce(null)
      const [ack] = await processIntents(
        baseParams([{ id: 'i-sin-solicitud', type: 'APPLY_DISCOUNT', payload: { orderId: 'order-12', discountId: 'disc-1' } }]),
      )
      expect(ack).toMatchObject({ status: 'REJECTED' })
    })

    it('control — CANCEL_ORDER con un cobro de hace 30 s sigue REJECTED y ni pregunta la edad', async () => {
      ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(cobroVivo())
      const [ack] = await processIntents(baseParams([{ id: 'i-cancel-espera', type: 'CANCEL_ORDER', payload: { orderId: 'order-12' } }]))
      expect(ack).toMatchObject({ status: 'REJECTED' })
      expect(prisma.terminalPaymentRequest.findFirst).not.toHaveBeenCalled()
    })
  })

  it('un rechazo SIN details sale como antes (sin la llave `details`)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    const { BadRequestError } = jest.requireActual('@/errors/AppError')
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(new BadRequestError('Cannot cancel a paid order'))
    const acks = await processIntents(baseParams([{ id: 'i-cancel-pagada', type: 'CANCEL_ORDER', payload: { orderId: 'order-12' } }]))
    expect(acks[0]).toEqual({
      id: 'i-cancel-pagada',
      status: 'REJECTED',
      errorCode: 'BUSINESS_RULE',
      message: 'Cannot cancel a paid order',
    })
  })

  // R11 (B2b T6c, Codex r5): una cuenta importada de SoftRestaurant no se rearma desde Avoqado. Sin red el rechazo es DEFINITIVO
  // (cuarentena con la causa), nunca RETRY: reintentarlo no lo arreglaría jamás y cortaría el FIFO del aparato para siempre.
  it.each([
    ['APPLY_DISCOUNT', () => orderMobileService.applyOrderDiscount, { orderId: 'order-12', discountId: 'disc-1' }],
    ['MERGE_ORDERS', () => orderMobileService.mergeOrders, { orderId: 'order-12', sourceOrderId: 'order-13' }],
    ['ADD_ITEMS', () => orderTpvService.addItemsToOrder, { orderId: 'order-12', items: [{ productId: 'p1', quantity: 1 }] }],
  ] as const)(
    'control — R11: %s sobre una importada → REJECTED ORDEN_IMPORTADA_DEL_POS con la causa (no RETRY)',
    async (type, escritor, payload) => {
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, status: 'PENDING', tableId: 't1', servedById: STAFF })
      const { rechazarSiEsImportada, MENSAJE_ORDEN_IMPORTADA } = jest.requireActual('@/services/shared/ordenImportada')
      let rechazo: unknown
      try {
        rechazarSiEsImportada({ originSystem: 'POS_SOFTRESTAURANT' })
      } catch (e) {
        rechazo = e
      }
      ;(escritor() as jest.Mock).mockRejectedValueOnce(rechazo)
      const acks = await processIntents(baseParams([{ id: `i-r11-${type}`, type, payload }]))
      expect(acks[0]).toEqual({
        id: `i-r11-${type}`,
        status: 'REJECTED',
        errorCode: 'ORDEN_IMPORTADA_DEL_POS',
        message: MENSAJE_ORDEN_IMPORTADA,
        details: { originSystem: 'POS_SOFTRESTAURANT' },
      })
    },
  )

  // 🔴 R14-1 (founder, 17-oct): una cuenta con vales de mostrador no se separa ni se junta. Sin red, el intent que choca con ese
  // guarda es un rechazo de negocio PERMANENTE (cuarentena visible con el aviso), nunca RETRY: reintentarlo no lo arreglaría jamás
  // y cortaría el FIFO del aparato.
  it.each([
    ['SPLIT_ORDER', () => orderMobileService.splitOrderItems, { orderId: 'order-12', itemRefs: [{ id: 'item-1' }] }],
    ['SPLIT_BY_SEAT', () => orderMobileService.splitOrderBySeat, { orderId: 'order-12' }],
    ['MERGE_ORDERS', () => orderMobileService.mergeOrders, { orderId: 'order-12', sourceOrderId: 'order-13' }],
  ] as const)(
    '🔴 R14-1: %s sobre una cuenta con vales → REJECTED AREA_TICKET_ORDER_NOT_SPLITTABLE con el aviso (no RETRY)',
    async (type, escritor, payload) => {
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, status: 'PENDING', tableId: 't1', servedById: STAFF })
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: 'item-1' }])
      const { rechazarSiLaCuentaTieneVales, MENSAJE_CUENTA_CON_VALES } = jest.requireActual('@/services/shared/cuentaConVales')
      let rechazo: unknown
      try {
        rechazarSiLaCuentaTieneVales({ areaTicketCheckoutSession: { id: 'sesion-vales' } })
      } catch (e) {
        rechazo = e
      }
      expect(rechazo).toBeDefined()
      ;(escritor() as jest.Mock).mockRejectedValueOnce(rechazo)
      const acks = await processIntents(baseParams([{ id: `i-r14-${type}`, type, payload }]))
      expect(acks[0]).toEqual({
        id: `i-r14-${type}`,
        status: 'REJECTED',
        errorCode: 'AREA_TICKET_ORDER_NOT_SPLITTABLE',
        message: MENSAJE_CUENTA_CON_VALES,
      })
    },
  )

  it('UPDATE_DETAILS y CANCEL_ORDER delegan en el mismo servicio que online', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    const acks = await processIntents(
      baseParams([
        { id: 'i15', seq: 1, type: 'UPDATE_DETAILS', payload: { orderId: 'order-12', name: 'Cumpleaños', covers: 6 } },
        { id: 'i16', seq: 2, type: 'CANCEL_ORDER', payload: { orderId: 'order-12', reason: 'Cliente se fue' } },
      ]),
    )
    expect(orderMobileService.updateOrderDetails).toHaveBeenCalled()
    expect(orderMobileService.cancelOrder).toHaveBeenCalledWith(VENUE, 'order-12', 'Cliente se fue', STAFF, expect.any(Function))
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
  })

  // La autorización del lote ya resolvió el piso de rol y el permiso vigente.
  // El reducer debe transportar ambos permisos por separado, con el staff del lote.
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('UPDATE_DETAILS pasa recibo %s y autoridad histórica %s sin confundirlos', async (receipt, historical) => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    const params = baseParams([
      { id: 'i-r42', seq: 1, type: 'UPDATE_DETAILS', payload: { orderId: 'order-12', customerId: 'cust-K', staffId: 'manager-spoof' } },
    ])
    params.authorizeIntent.mockImplementation((_i: any, permission: string) => {
      if (permission === 'payments:create') return receipt
      if (permission === 'orders:attach-customer') return historical
      return true
    })
    const acks = await processIntents(params)
    expect(acks[0].status).toBe('ACKED')
    expect(orderMobileService.updateOrderDetails).toHaveBeenCalledWith(
      VENUE,
      'order-12',
      expect.objectContaining({ customerId: 'cust-K' }),
      {
        // hz:2eb4740a:D14: la cuenta pudo cobrarse con lo que veía la caja; desde la cola no se mueve lo ya enviado.
        desdeLaCola: true,
        puedeCambiarClienteEnVentaCobrada: receipt,
        customerAttribution: { staffId: STAFF, canAssignHistorical: historical, canAttachAtReceipt: receipt },
      },
    )
  })

  it.each([
    [403, 'CUSTOMER_ASSIGNMENT_REQUIRES_MANAGER'],
    [409, 'SALE_CUSTOMER_ALREADY_ASSIGNED'],
  ])('UPDATE_DETAILS: rechazo %s %s queda REJECTED y no RETRY', async (statusCode, code) => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    const denied = Object.assign(new Error('No se puede asignar este cliente a la venta.'), { statusCode, code })
    ;(orderMobileService.updateOrderDetails as jest.Mock).mockRejectedValueOnce(denied)
    const acks = await processIntents(
      baseParams([{ id: 'i-r42b', seq: 1, type: 'UPDATE_DETAILS', payload: { orderId: 'order-12', customerId: 'cust-K' } }]),
    )
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: code, message: denied.message })
    expect(orderMobileService.updateOrderDetails).toHaveBeenCalledTimes(1)
  })

  // ─── SPLIT_ORDER / MERGE_ORDERS (Fase 3, split offline) ───────────────────

  it('SPLIT_ORDER resuelve items por externalId (offline) y mapea el cheque nuevo a newLocalOrderId', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, tableId: 't1', servedById: STAFF })
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
      { id: 'item-real-1', externalId: 'sync:i19:0', orderId: 'order-20' },
      { id: 'item-real-2', externalId: 'sync:i19:1', orderId: 'order-20' },
    ])
    ;(orderMobileService.splitOrderItems as jest.Mock).mockResolvedValue({
      source: { id: 'order-20', orderNumber: 'A-1', total: 100, version: 4 },
      created: { id: 'order-21', orderNumber: 'A-2', total: 60, version: 1 },
    })

    const acks = await processIntents(
      baseParams([
        {
          id: 'i20',
          seq: 1,
          type: 'SPLIT_ORDER',
          payload: {
            orderId: 'order-20',
            // El dispositivo NO conoce los ids de server: manda los externalId
            // deterministas que ADD_ITEMS inyectó cuando no había red.
            itemRefs: [{ externalId: 'sync:i19:0' }, { externalId: 'sync:i19:1' }],
            newLocalOrderId: 'local-split-B',
          },
        },
      ]),
    )

    // Con llave va con lo de la cola: su huella, su reserva y cómo cerrar el rechazo (hz:cf2c4372:D4).
    expect(orderMobileService.splitOrderItems).toHaveBeenCalledWith(VENUE, 'order-20', ['item-real-1', 'item-real-2'], STAFF, {
      newLocalOrderId: 'local-split-B',
      dejarHuella: expect.any(Function),
      cola: { reserva: 'i20', cerrarRechazo: expect.any(Function) },
    })
    expect(acks[0]).toMatchObject({
      status: 'ACKED',
      result: { createdOrderId: 'order-21', createdOrderNumber: 'A-2', newLocalOrderId: 'local-split-B' },
    })
  })

  it('🔴 SPLIT_ORDER es TODO-O-NADA: si una referencia no resuelve, NO separa a medias', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, tableId: 't1', servedById: STAFF })
    // Pidió separar 3 items pero solo 2 existen (uno se borró mientras estaba offline).
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: 'item-real-1' }, { id: 'item-real-2' }])

    const acks = await processIntents(
      baseParams([
        {
          id: 'i21',
          type: 'SPLIT_ORDER',
          payload: {
            orderId: 'order-22',
            itemRefs: [{ externalId: 'sync:x:0' }, { externalId: 'sync:x:1' }, { externalId: 'sync:x:2' }],
          },
        },
      ]),
    )

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    // Lo que importa: jamás se partió el cheque con el subconjunto que sí resolvió.
    expect(orderMobileService.splitOrderItems).not.toHaveBeenCalled()
  })

  it('cadena offline completa: abrir mesa → separar cheque → cobrar el cheque SEPARADO por su id local', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({
      order: { id: 'order-30', orderNumber: 'A-9', version: 1 },
      isNewOrder: true,
    })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: 'item-1', externalId: 'sync:i30b:0', orderId: 'order-30' }])
    ;(orderMobileService.splitOrderItems as jest.Mock).mockResolvedValue({
      source: { id: 'order-30', orderNumber: 'A-9', total: 80, version: 3 },
      created: { id: 'order-31', orderNumber: 'A-10', total: 40, version: 1 },
    })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ payment: { id: 'pay-1' } })

    const acks = await processIntents(
      baseParams([
        { id: 'i30', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-M' } },
        {
          id: 'i31',
          seq: 2,
          type: 'SPLIT_ORDER',
          payload: { localOrderId: 'local-M', itemRefs: [{ externalId: 'sync:i30b:0' }], newLocalOrderId: 'local-M-split' },
        },
        // El dispositivo cobra el cheque separado sin haber visto NUNCA su id real.
        { id: 'i32', seq: 3, type: 'PAY_CASH', payload: { localOrderId: 'local-M-split', amountCents: 4000 } },
      ]),
    )

    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    // La prueba de fuego: el cobro aterrizó en el cheque NUEVO (order-31), no en el original.
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-31',
      expect.objectContaining({ amount: 4000, idempotencyKey: 'i32', staffId: STAFF }),
    )
  })

  it('MERGE_ORDERS resuelve destino y origen (ambos pueden ser ids locales)', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 5, tableId: 't1', servedById: STAFF })
    yaContestado({ 'local-T': 'order-40', 'local-S': 'order-41' }) // destino y origen

    const acks = await processIntents(
      baseParams([{ id: 'i40', type: 'MERGE_ORDERS', payload: { localOrderId: 'local-T', sourceLocalOrderId: 'local-S' } }]),
    )

    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'order-40', 'order-41', STAFF, { porCuenta: false })
    // hz:b7db38c8:D1: con la llave del intent (la del POST de ese toque) y la regla de mesa ajena, que se mira dentro del recibo.
    expect(jest.requireMock('@/services/mobile/unirCuentas.mobile.service').unirCuentasConRecibo).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: { version: 1, id: expect.any(String), deviceId: expect.any(String) },
        cola: { soloSusMesas: false },
      }),
    )
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-40', mergedFromOrderId: 'order-41' } })
  })

  it('SPLIT_ORDER sobre mesa de otro mesero → TABLE_OWNED_BY_OTHER (sync no es puerta trasera)', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-maria',
      servedBy: { firstName: 'María', lastName: 'González' },
    })

    const acks = await processIntents(
      baseParams([{ id: 'i41', type: 'SPLIT_ORDER', payload: { orderId: 'order-50', itemRefs: [{ id: 'item-9' }] } }]),
    )

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
    expect(orderMobileService.splitOrderItems).not.toHaveBeenCalled()
  })

  it('rechazo de negocio de split (cuenta con descuento) → REJECTED visible, no crash del batch', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 1, tableId: 't1', servedById: STAFF })
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: 'item-1' }])
    ;(orderMobileService.splitOrderItems as jest.Mock).mockRejectedValue(
      new Error('Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'),
    )

    const acks = await processIntents(
      baseParams([{ id: 'i42', type: 'SPLIT_ORDER', payload: { orderId: 'order-60', itemRefs: [{ id: 'item-1' }] } }]),
    )

    expect(acks[0].status).toBe('REJECTED')
    expect(acks[0].message).toContain('Quita los descuentos')
  })

  it('SPLIT_BY_SEAT mapea CADA cheque creado al id local de SU asiento', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't1', servedById: STAFF })
    ;(orderMobileService.splitOrderBySeat as jest.Mock).mockResolvedValue({
      source: { id: 'order-70', orderNumber: 'A-1', total: 50, seat: 1 },
      created: [
        { id: 'order-71', orderNumber: 'A-1-S2', seat: 2, total: 30 },
        { id: 'order-72', orderNumber: 'A-1-S3', seat: 3, total: 20 },
      ],
    })

    const acks = await processIntents(
      baseParams([
        {
          id: 'i50',
          seq: 1,
          type: 'SPLIT_BY_SEAT',
          payload: {
            orderId: 'order-70',
            // El asiento 1 se queda en la cuenta original: su uuid sobra y no
            // se mapea. Sobrar es inofensivo; faltar no.
            seatLocalOrderIds: { '1': 'local-s1', '2': 'local-s2', '3': 'local-s3' },
          },
        },
        // Cada asiento se cobra por separado, cada uno por SU id local.
        { id: 'i51', seq: 2, type: 'PAY_CASH', payload: { localOrderId: 'local-s2', amountCents: 3000 } },
        { id: 'i52', seq: 3, type: 'PAY_CASH', payload: { localOrderId: 'local-s3', amountCents: 2000 } },
      ]),
    )

    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    // Cada cobro aterrizó en el cheque de SU asiento — no se cruzaron.
    expect(orderMobileService.payCashOrder).toHaveBeenNthCalledWith(1, VENUE, 'order-71', expect.objectContaining({ amount: 3000 }))
    expect(orderMobileService.payCashOrder).toHaveBeenNthCalledWith(2, VENUE, 'order-72', expect.objectContaining({ amount: 2000 }))
  })

  it('mesa abierta OFFLINE: abrir → ronda → separar por externalId, todo por ids locales', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({
      order: { id: 'order-80', orderNumber: 'A-20', version: 1 },
      isNewOrder: true,
    })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ id: 'order-80', version: 2 })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, tableId: 't9', servedById: STAFF })
    // El reducer inyectó `sync:i61:0` y `sync:i61:1` al aplicar el ADD_ITEMS;
    // el dispositivo los conoce porque son deterministas.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ id: 'item-real-A', externalId: 'sync:i61:0', orderId: 'order-80' }])
    ;(orderMobileService.splitOrderItems as jest.Mock).mockResolvedValue({
      source: { id: 'order-80', orderNumber: 'A-20', total: 60, version: 3 },
      created: { id: 'order-81', orderNumber: 'A-21', total: 40, version: 1 },
    })

    const acks = await processIntents(
      baseParams([
        { id: 'i60', seq: 1, type: 'OPEN_TABLE', payload: { tableId: 't9', localOrderId: 'local-Z' } },
        { id: 'i61', seq: 2, type: 'ADD_ITEMS', payload: { localOrderId: 'local-Z', items: [{ productId: 'p1', quantity: 1 }] } },
        {
          id: 'i62',
          seq: 3,
          type: 'SPLIT_ORDER',
          payload: { localOrderId: 'local-Z', itemRefs: [{ externalId: 'sync:i61:0' }], newLocalOrderId: 'local-Z-split' },
        },
      ]),
    )

    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    // El split resolvió el cheque por su id LOCAL (nunca existió un id de server
    // en el dispositivo) y los items por su externalId.
    expect(orderMobileService.splitOrderItems).toHaveBeenCalledWith(
      VENUE,
      'order-80',
      ['item-real-A'],
      STAFF,
      expect.objectContaining({ newLocalOrderId: 'local-Z-split' }),
    )
    // Con llave se busca en el negocio, no sólo en la cuenta: la llamada directa del mismo toque pudo llevárselo ya (8-c, 8-l).
    expect(prisma.orderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { externalId: { in: ['sync:i61:0'] }, order: { venueId: VENUE } } }),
    )
  })

  it('carrera P2002 al persistir → devuelve el ack del ganador', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({ order: { id: 'order-7', version: 1 }, isNewOrder: false })
    ;(prisma.posSyncIntent.create as jest.Mock).mockRejectedValue({ code: 'P2002' })
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null) // dedup inicial: no existe
      .mockResolvedValueOnce({ status: 'ACKED', errorCode: null, resultJson: { orderId: 'order-7' } }) // relectura tras P2002
    const acks = await processIntents(baseParams([{ id: 'i11', type: 'OPEN_TABLE', payload: { tableId: 't3' } }]))
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'order-7' } })
  })

  describe('requiredPermissionForIntent — espejo EXACTO de la ruta online equivalente', () => {
    // Regresión: cortesía y descuento tienen permiso propio online; un genérico
    // orders:update dejaría a WAITER/CASHIER comp-ear offline lo que online
    // tienen prohibido (replay ≠ puerta trasera).
    it.each([
      // 🔴 2026-08-17 — auditoría de permisos de piso, "Forma B": abrir, liberar y mover
      // mesa son actos de SALA y sus rutas online migraron a `tables:update`. Meter
      // líneas (ADD_ITEMS) SÍ es comanda y se queda en `orders:create`.
      ['OPEN_TABLE', 'tables:update'],
      ['ADD_ITEMS', 'orders:create'],
      ['CLEAR_TABLE', 'tables:update'],
      ['PAY_CASH', 'payments:create'],
      // 🔴 2026-08-17 — auditoría de piso, caso #9: deshacer una venta SIN cobrar es del
      // mostrador. El servicio rechaza órdenes con pagos (PAID o PARTIAL), así que el
      // permiso acotado no anula un cheque ya cobrado ni por la vía offline.
      ['CANCEL_ORDER', 'orders:cancel-unpaid'],
      ['COMP_ORDER', 'orders:comp'],
      ['APPLY_DISCOUNT', 'discounts:apply'],
      ['APPLY_SERVICE_CHARGE', 'orders:update'],
      ['UPDATE_DETAILS', 'orders:update'],
      ['MOVE_ORDER', 'tables:update'],
      ['ASSIGN_ORDER', 'orders:update'],
      ['SPLIT_ORDER', 'orders:update'],
      ['SPLIT_BY_SEAT', 'orders:update'],
      // 🔴 Fusionar tiene permiso PROPIO desde 2026-08. Con el genérico
      // orders:update, apagar el WiFi era la puerta trasera: online el mesero
      // recibe el teclado del PIN, y offline el mismo toque se aplicaba solo al
      // reconectar, sin autorización y sin PERMISSION_OVERRIDE_USED.
      ['MERGE_ORDERS', 'orders:merge'],
    ])('%s → %s', (type, permission) => {
      expect(requiredPermissionForIntent(type)).toBe(permission)
    })

    // «Deshacer separación» lo hace quien puede separar (founder, 22-dic-2026: hz:14c40593:D4), pero sólo con el `true` exacto.
    it.each([
      [true, 'orders:update'],
      ['true', 'orders:merge'],
      [1, 'orders:merge'],
      [null, 'orders:merge'],
      [undefined, 'orders:merge'],
    ])('MERGE_ORDERS con deshacerSeparacion %p → %s', (deshacerSeparacion, permission) => {
      expect(requiredPermissionsForIntent({ id: 'i-1', type: 'MERGE_ORDERS', payload: { deshacerSeparacion } })).toEqual([permission])
    })

    it('COMP_ORDER sin orders:comp → REJECTED PERMISSION_DENIED sin aplicar cortesía', async () => {
      const params = baseParams([{ id: 'i-comp-perm', type: 'COMP_ORDER', payload: { orderId: 'order-1' } }])
      params.authorizeIntent.mockReturnValue(false)

      const acks = await processIntents(params)

      expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'COMP_ORDER' }), 'orders:comp')
      expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    })
  })
})

/**
 * 🔴 El replay NO es puerta trasera — la versión que faltaba.
 *
 * `requiredPermissionForIntent` ya impedía comp-ear con un COMP_ORDER sin
 * `orders:comp`. Pero la MISMA cortesía viaja dentro de un `ADD_ITEMS`
 * (`isCortesia: true` deja la línea en total 0), y ese intent sólo pedía
 * `orders:create` — que tiene cualquier mesero. La puerta seguía abierta por
 * la ventana.
 *
 * Y el payload del batch sólo se validaba en `id` y `type`: los items entraban
 * como `any`, así que una cantidad no positiva bajaba el total de la cuenta y
 * después la deducción de inventario, que multiplica por `quantity`, SUMABA
 * mercancía al stock.
 */
describe('ADD_ITEMS — la cortesía y las cantidades no se cuelan por el replay', () => {
  const addItems = (items: any[]) => baseParams([{ id: 'i-add', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items } }])

  beforeEach(() => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockResolvedValue({ id: 'order-1', version: 4 })
  })

  it('una línea de cortesía exige orders:comp ADEMÁS de orders:create', async () => {
    const params = addItems([{ productId: 'p1', quantity: 1, isCortesia: true, cortesiaReason: 'Cliente molesto' }])
    params.authorizeIntent.mockImplementation((_i: any, perm: string) => perm !== 'orders:comp')

    const acks = await processIntents(params)

    expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'ADD_ITEMS' }), 'orders:comp')
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  // Mismo patrón que la cortesía de arriba, pero para promociones (Task 3 del
  // plan 2026-08-15): el guard puro (`requiredPermissionsForIntent`) ya tenía
  // cobertura unitaria en `syncPromotionPermission.test.ts`, pero eso sólo
  // probaba que la LISTA trae el permiso — no que el reducer COMPLETO bloquea
  // el efecto. Sin este test, un refactor futuro de `processIntents` /
  // `applyIntent` / `applyAddItems` podría reintroducir el mismo hueco P1 sin
  // que ninguna suite lo note.
  it('una línea con promotionRef exige discounts:apply ADEMÁS de orders:create — y bloquea el efecto', async () => {
    const params = addItems([{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }])
    params.authorizeIntent.mockImplementation((_i: any, perm: string) => perm !== 'discounts:apply')

    const acks = await processIntents(params)

    expect(params.authorizeIntent).toHaveBeenCalledWith(expect.objectContaining({ type: 'ADD_ITEMS' }), 'discounts:apply')
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(promotionService.applyPromotionToOrder).not.toHaveBeenCalled()
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  // ── Paridad con el camino online (review final de la rama de promociones) ──
  // El controller online ya rechaza estos dos payloads; el reducer los aceptaba
  // y perdía dinero en silencio. 3B escribe Android e iOS contra el MISMO
  // modelo mental, así que los dos caminos tienen que rechazar igual.

  it('🔴 un item mixto (producto + promoción) se RECHAZA: el productId se evaporaba en silencio', async () => {
    // applyAddItems mandaba el item ENTERO a la rama de promoción, así que el
    // producto que el cajero capturó no se cobraba nunca. Subcobro.
    const params = addItems([
      { productId: 'p1', quantity: 1, promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
    ])

    const acks = await processIntents(params)

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(promotionService.applyPromotionToOrder).not.toHaveBeenCalled()
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('🔴 una promoción con cantidad > 1 se RECHAZA: 3 combos se cobraban como 1', async () => {
    // El motor cobra UNA instancia por promotionRef y `quantity` se ignoraba:
    // 3 combos entraban al ticket como 1. Subcobro de 2/3 del valor.
    const params = addItems([{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] }, quantity: 3 }])

    const acks = await processIntents(params)

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(promotionService.applyPromotionToOrder).not.toHaveBeenCalled()
  })

  it('el rechazo es PERMANENTE (REJECTED → cuarentena), nunca RETRY ni ACKED', async () => {
    // Un payload malo no mejora reintentándolo: convertirlo en RETRY lo dejaría
    // girando para siempre, y ACKearlo lo perdería sin que nadie lo vea.
    const params = addItems([{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] }, quantity: 3 }])

    const acks = await processIntents(params)

    expect(acks[0].status).toBe('REJECTED')
  })

  it('una promoción con quantity 1 SÍ pasa (un combo = una instancia; es lo que emite un carrito normal)', async () => {
    const params = addItems([{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] }, quantity: 1 }])

    const acks = await processIntents(params)

    expect(acks[0].errorCode).not.toBe('INVALID_PAYLOAD')
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalledWith(
      VENUE,
      'order-1',
      [expect.objectContaining({ promotionRef: expect.objectContaining({ promotionInstanceId: 'uuid-1' }) })],
      3,
      true,
      expect.any(Function),
      expect.any(Date),
      PRECIO_MOSTRADO,
    )
  })

  it('ADD_ITEMS conserva los tiempos históricos por grupo y la hora de venta (acotada) del combo', async () => {
    const vendidoHace = new Date(Date.now() - 40 * 60_000)
    const selections = [
      { groupId: 'g1', optionId: 'o1', serviceCourse: { id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' } },
      { groupId: 'g2', optionId: 'o2', serviceCourse: { id: 'old-dessert', label: 'Con el postre', kind: 'STANDARD' } },
    ]
    const acks = await processIntents(
      baseParams([
        {
          id: 'i-add',
          type: 'ADD_ITEMS',
          createdAtLocal: vendidoHace.getTime(),
          payload: {
            orderId: 'order-1',
            items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections }, quantity: 1 }],
          },
        },
      ]),
    )
    expect(acks[0].status).toBe('ACKED')
    const [, , ronda, , , , combosVendidosEn] = (orderTpvService.addItemsToOrder as jest.Mock).mock.calls[0]
    expect(ronda).toEqual([
      { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections }, externalId: 'sync:i-add:0' },
    ])
    // La vigencia y el envío a cocina del combo usan la hora en que se vendió sin red, no la del sync.
    expect(combosVendidosEn).toEqual(vendidoHace)
  })

  it('con orders:comp la cortesía offline SÍ pasa — no se rompe el flujo legítimo', async () => {
    const params = addItems([{ productId: 'p1', quantity: 1, isCortesia: true, cortesiaReason: 'Cliente molesto' }])

    const acks = await processIntents(params)

    expect(acks[0]).toMatchObject({ status: 'ACKED' })
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalled()
  })

  it('una ronda normal no pide orders:comp', async () => {
    const params = addItems([{ productId: 'p1', quantity: 2 }])

    const acks = await processIntents(params)

    expect(params.authorizeIntent).not.toHaveBeenCalledWith(expect.anything(), 'orders:comp')
    expect(acks[0]).toMatchObject({ status: 'ACKED' })
  })

  it.each([
    ['cero', 0],
    ['negativa', -1],
    ['fraccionaria', 1.5],
    ['no numérica', 'dos'],
  ])('cantidad %s → REJECTED sin tocar la orden', async (_label, quantity) => {
    const acks = await processIntents(addItems([{ productId: 'p1', quantity }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('un precio custom negativo → REJECTED (restaría del total de la cuenta)', async () => {
    const acks = await processIntents(addItems([{ customName: 'Ajuste', customUnitPriceCents: -5000, quantity: 1 }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('una línea de monto libre legítima sigue pasando', async () => {
    const acks = await processIntents(addItems([{ customName: 'Corcho', customUnitPriceCents: 15000, quantity: 1 }]))

    expect(acks[0]).toMatchObject({ status: 'ACKED' })
    expect(orderTpvService.addItemsToOrder).toHaveBeenCalled()
  })

  it('un peso no positivo → REJECTED (la deducción de inventario usa ese número)', async () => {
    const acks = await processIntents(addItems([{ productId: 'p1', quantity: 1, weightQuantity: 0 }]))

    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('un peso legítimo sigue pasando', async () => {
    const acks = await processIntents(addItems([{ productId: 'p1', quantity: 1, weightQuantity: 0.75 }]))

    expect(acks[0]).toMatchObject({ status: 'ACKED' })
  })
})

/**
 * Plan3b T4 — la promoción de un ADD_ITEMS espera el candado de la orden y relee bajo él. Su clasificación no cambia: un
 * rechazo de NEGOCIO sigue siendo REJECTED, y una espera que agota la transacción (P2028) es transitoria → RETRY, sin persistir y
 * cortando el batch. hz:5bda0b30:D3: la ronda con combos es UNA transacción (`addItemsToOrder`): el rechazo llega de ahí y no deja
 * nada guardado, así que ya no hay compensación (borraba combos que otra ejecución sí guardó, Codex r1 #1).
 */
describe('ADD_ITEMS con promoción — clasificación tras el candado de la orden (Plan3b T4)', () => {
  const promo = { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.delete as jest.Mock).mockResolvedValue({})
    ;(prisma.order.findFirst as jest.Mock).mockReset().mockResolvedValue({ version: 3, status: 'PENDING' })
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockReset().mockResolvedValue({ version: 4, total: 120 })
    ;(prisma.orderPromotion.count as jest.Mock).mockReset().mockResolvedValue(0)
    ;(prisma.orderItem.findMany as jest.Mock).mockReset().mockResolvedValue([])
  })

  it('un rechazo de NEGOCIO leído bajo el candado → REJECTED, sin compensación (la transacción no dejó nada)', async () => {
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValue(
      new BadRequestError('A una cuenta ya pagada no se le pueden agregar promociones.'),
    )

    const acks = await processIntents(baseParams([{ id: 'i-promo', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [promo] } }]))

    expect(acks[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'BUSINESS_RULE',
      message: 'A una cuenta ya pagada no se le pueden agregar promociones.',
    })
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED' }) }),
    )
  })

  it('una espera del candado que agota la transacción (P2028) → RETRY: no persiste y corta el batch', async () => {
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Transaction already closed: the transaction expired while waiting'), { code: 'P2028' }),
    )

    const acks = await processIntents(
      baseParams([
        { id: 'i-promo', seq: 1, type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [promo] } },
        { id: 'i-next', seq: 2, type: 'APPLY_DISCOUNT', payload: { orderId: 'order-1', discountId: 'd1' } },
      ]),
    )

    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ id: 'i-promo', status: 'RETRY', errorCode: 'P2028' })
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    expect(orderMobileService.applyOrderDiscount).not.toHaveBeenCalled()
  })

  // 🔴 hz:5bda0b30:D3 (Codex r4 F1–F4 de cocina-avisos-perdidos): cada combo se guardaba en su propia transacción y los productos
  // en otra. Si el SERVIDOR moría a la mitad quedaba un combo sin aviso a cocina, la ronda no se retomaba y lo que faltaba nunca
  // llegaba; y el barrido podía cocinar un combo que la compensación borraba después. Ahora la ronda ENTERA va en UNA llamada a
  // `addItemsToOrder` (la misma de la ronda con red): combos y productos, la marca de cocina en su CAS y la huella adentro.
  describe('🔴 hz:5bda0b30:D3 · la ronda con combos es UNA transacción', () => {
    const otro = { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-2', selections: [] } }
    const llamadas = () => (orderTpvService.addItemsToOrder as jest.Mock).mock.calls

    it('ronda de DOS combos: una sola llamada con los dos y sus prefijos; nada se guarda aparte ni la cola marca o arma', async () => {
      const [ack] = await processIntents(
        baseParams([{ id: 'i-dos', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [promo, otro] } }]),
      )

      expect(ack).toMatchObject({ id: 'i-dos', status: 'ACKED', result: { orderId: 'order-1', version: 4, total: 120 } })
      expect(llamadas()).toHaveLength(1)
      expect(llamadas()[0].slice(0, 5)).toEqual([
        VENUE,
        'order-1',
        [
          { promotionRef: promo.promotionRef, externalId: 'sync:i-dos:0' },
          { promotionRef: otro.promotionRef, externalId: 'sync:i-dos:1' },
        ],
        3,
        true,
      ])
      expect(promotionService.applyPromotionToOrder).not.toHaveBeenCalled()
      expect(prisma.order.updateMany).not.toHaveBeenCalled()
      expect(armarComandasTrasCommitMock).not.toHaveBeenCalled()
      expect(debeMarcarCocinaMock).not.toHaveBeenCalled()
    })

    it('ronda MIXTA: combos y productos en la MISMA llamada, con las llaves de siempre y la versión leída al inicio', async () => {
      const [ack] = await processIntents(
        baseParams([
          { id: 'i-mixta-d3', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [{ productId: 'p-1', quantity: 2 }, promo] } },
        ]),
      )

      expect(ack).toMatchObject({ status: 'ACKED' })
      expect(llamadas()).toHaveLength(1)
      expect(llamadas()[0][2]).toEqual([
        { promotionRef: promo.promotionRef, externalId: 'sync:i-mixta-d3:1' },
        { productId: 'p-1', quantity: 2, externalId: 'sync:i-mixta-d3:0' },
      ])
      expect(llamadas()[0][3]).toBe(3)
      // Ya no hay transacciones previas que muevan la versión: no se relee.
      expect(prisma.order.findFirst).toHaveBeenCalledTimes(1)
    })

    it('el combo viaja sólo con su referencia y su llave: un campo suelto del carrito no lo vuelve un producto', async () => {
      await processIntents(
        baseParams([
          {
            id: 'i-suelto',
            type: 'ADD_ITEMS',
            payload: {
              orderId: 'order-1',
              items: [{ ...promo, quantity: 1, customName: 'Combo comida', notes: 'sin hielo', externalId: 'sync:i-suelto:0' }],
            },
          },
        ]),
      )

      expect(llamadas()[0][2]).toEqual([{ promotionRef: promo.promotionRef, externalId: 'sync:i-suelto:0' }])
    })

    // Codex r1 #2: la ronda que YA está entera en la cuenta (la guardó la ruta con red o un intento que perdió su respuesta) se
    // contesta sin escribir, como cuando cada combo contestaba `created:false`: una cuenta cobrada no la rechaza ni una reembolsada
    // se reabre.
    it('ronda YA guardada entera (combos por instancia y productos por llave): ACKED sin tocar la cuenta', async () => {
      // La primera lectura es de antes de que la ruta con red guardara la ronda; el ACK trae la de después (Codex r2 #2).
      ;(prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ version: 8, status: 'PENDING', total: 0 })
        .mockResolvedValueOnce({ version: 9, status: 'COMPLETED', total: 290 })
      ;(prisma.orderPromotion.count as jest.Mock).mockResolvedValue(2)
      // Están TODAS las llaves de la ronda tal como quedan tras normalizar (Codex r3 #1).
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ externalId: 'sync:i-ya:0' }, { externalId: 'sync:i-ya:1' }])

      const [ack] = await processIntents(
        baseParams([
          {
            id: 'i-ya',
            type: 'ADD_ITEMS',
            payload: { orderId: 'order-1', items: [promo, otro, { productId: 'p-1', quantity: 2 }, { productId: 'p-1', quantity: 1 }] },
          },
        ]),
      )

      expect(ack).toMatchObject({ id: 'i-ya', status: 'ACKED', result: { orderId: 'order-1', version: 9, total: 290 } })
      expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
      expect(prisma.orderPromotion.count).toHaveBeenCalledWith({ where: { orderId: 'order-1', instanceId: { in: ['uuid-1', 'uuid-2'] } } })
      expect(prisma.orderItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { orderId: 'order-1', externalId: { in: ['sync:i-ya:0', 'sync:i-ya:1'] } } }),
      )
    })

    it('hz:ad478f92:D2 (Codex r3 #4): si sólo falla la lectura del aviso de cuenta aparte, la ronda guardada se confirma igual', async () => {
      ;(prisma.order.findFirst as jest.Mock)
        .mockResolvedValueOnce({ version: 8, status: 'PENDING', total: 0 })
        .mockResolvedValueOnce({ version: 9, status: 'PENDING', total: 290 })
      ;(prisma.orderPromotion.count as jest.Mock).mockResolvedValue(2)
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ externalId: 'sync:i-aviso:0' }, { externalId: 'sync:i-aviso:1' }])
      // Sólo la lectura del aviso (la que busca dónde quedó la ronda) se cae por la base.
      const lecturaDelAviso = jest.fn()
      ;(prisma.$queryRaw as jest.Mock).mockImplementation((sql: TemplateStringsArray) => {
        if (!sql.join('').includes('WITH donde')) return Promise.resolve([])
        lecturaDelAviso()
        return Promise.reject(Object.assign(new Error('pool timeout'), { code: 'P2024' }))
      })

      const [ack] = await processIntents(
        baseParams([
          {
            id: 'i-aviso',
            type: 'ADD_ITEMS',
            payload: { orderId: 'order-1', items: [promo, otro, { productId: 'p-1', quantity: 2 }, { productId: 'p-1', quantity: 1 }] },
          },
        ]),
      )

      // Antes de r4 era RETRY: frenaba la cola del aparato (con sus cobros) por un dato que sólo es un aviso.
      expect(ack).toMatchObject({ id: 'i-aviso', status: 'ACKED', result: { orderId: 'order-1', version: 9 } })
      expect((ack.result as any).cuentaAparte).toBeUndefined()
      expect(lecturaDelAviso).toHaveBeenCalled()
      ;(prisma.$queryRaw as jest.Mock).mockReset() // `clearAllMocks` no quita la implementación: que no pase a las demás pruebas
    })

    it('ronda guardada a MEDIAS (falta un combo o una de sus llaves): va completa a la transacción de la ronda', async () => {
      ;(prisma.orderPromotion.count as jest.Mock).mockResolvedValueOnce(1).mockResolvedValueOnce(2)
      // Falta un combo; después falta UNA de las llaves (la otra ya estaba, Codex r3 #1): ninguna de las dos está guardada.
      ;(prisma.orderItem.findMany as jest.Mock)
        .mockResolvedValueOnce([{ externalId: 'sync:i-falta-combo:0' }, { externalId: 'sync:i-falta-combo:1' }])
        .mockResolvedValueOnce([{ externalId: 'sync:i-falta-producto:0' }])
      const ronda = (id: string) => ({
        id,
        type: 'ADD_ITEMS',
        payload: { orderId: 'order-1', items: [promo, otro, { productId: 'p-1', quantity: 2 }, { productId: 'p-2', quantity: 1 }] },
      })

      await processIntents(baseParams([ronda('i-falta-combo')]))
      await processIntents(baseParams([ronda('i-falta-producto')]))

      expect(llamadas()).toHaveLength(2)
    })

    it('la ronda con combos nace RETOMABLE y su huella va DENTRO de la transacción de la ronda', async () => {
      let huella: unknown
      ;(orderTpvService.addItemsToOrder as jest.Mock).mockImplementation(async (...args: any[]) => {
        const tx = { posSyncIntent: { updateMany: jest.fn(async (a: any) => ((huella = a.data.resultJson), { count: 1 })) } }
        await args[5](tx, { orderId: 'order-1' })
        return { version: 4, total: 120 }
      })

      const [ack] = await processIntents(
        baseParams([{ id: 'i-huella', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [promo, otro] } }]),
      )

      expect(ack).toMatchObject({ status: 'ACKED' })
      expect(prisma.posSyncIntent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ resultJson: { protocolo: 'huella-v1', retomable: true } }),
      })
      expect(huella).toEqual({ protocolo: 'huella-v1', retomable: true, huella: { orderId: 'order-1' } })
    })
  })
})

describe('KDS_TICKET_MARK — marcas de cocina hechas sin red (etapa 3 del KDS)', () => {
  const marca = (payload: Record<string, unknown>, staffId?: string) =>
    processIntents(baseParams([{ id: 'k1', type: 'KDS_TICKET_MARK', payload, staffId, createdAtLocal: Date.now() - 5_000 }]))

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.delete as jest.Mock).mockResolvedValue({})
    markKitchenTicketMock.mockReset().mockResolvedValue(undefined)
  })

  it('LISTO sin red ⇒ ACKED y la marca llega con su folio, estación y acción', async () => {
    const [ack] = await marca({ sourceKey: 'round:rk-1:st-1', stationId: 'st-1', action: 'BUMP', label: '47-001' })
    expect(ack.status).toBe('ACKED')
    expect(markKitchenTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: VENUE,
        sourceKey: 'round:rk-1:st-1',
        stationId: 'st-1',
        action: 'BUMP',
        label: '47-001',
        at: expect.any(Date),
      }),
    )
  })

  it('una marca ilegible se reconoce y se ignora: nunca cuarentena', async () => {
    const [ack] = await marca({ sourceKey: 'cualquier cosa', action: 'BORRAR' })
    expect(ack.status).toBe('ACKED')
    expect(markKitchenTicketMock).not.toHaveBeenCalled()
  })

  it('un error de negocio al marcar se reconoce (no bloquea los cobros encolados detrás)', async () => {
    markKitchenTicketMock.mockRejectedValue(Object.assign(new Error('raro'), { code: 'P2003' }))
    const [ack] = await marca({ sourceKey: 'sale:e1:none', action: 'FALLBACK_PRINTED' })
    expect(ack.status).toBe('ACKED')
  })

  it('un error TRANSITORIO de base se reintenta', async () => {
    markKitchenTicketMock.mockRejectedValue(Object.assign(new Error('pool'), { code: 'P2024' }))
    const [ack] = await marca({ sourceKey: 'sale:e1:none', action: 'FALLBACK_PRINTED' })
    expect(ack.status).toBe('RETRY')
  })

  it('la tablet de cocina cambia de persona cada turno: la marca de OTRA persona no es ACTOR_MISMATCH', async () => {
    const [ack] = await marca({ sourceKey: 'sale:e1:none', action: 'BUMP' }, 'staff-otro')
    expect(ack.status).toBe('ACKED')
  })

  // hz:2eb4740a:D9: «salió en papel» la manda la caja sola tras imprimir; LISTO lo toca la cocina.
  it.each([
    ['FALLBACK_PRINTED', 'orders:read'],
    ['BUMP', 'orders:update'],
    ['BORRAR', 'orders:update'],
    [undefined, 'orders:update'],
  ])('la marca %p pide %s', (action, permission) => {
    expect(requiredPermissionsForIntent({ id: 'k1', type: 'KDS_TICKET_MARK', payload: { action } })).toEqual([permission])
  })

  it.each([
    ['FALLBACK_PRINTED', 'ACKED', 1],
    ['BUMP', 'REJECTED', 0],
  ])('quien no puede cambiar cuentas: %s ⇒ %s', async (action, status, veces) => {
    const params = baseParams([{ id: 'k1', type: 'KDS_TICKET_MARK', payload: { sourceKey: 'round:rk-1:st-1', action } }])
    params.authorizeIntent.mockImplementation((_intent: any, permission: string) => permission !== 'orders:update')
    const [ack] = await processIntents(params)
    expect(ack.status).toBe(status)
    expect(markKitchenTicketMock).toHaveBeenCalledTimes(veces)
  })

  // Codex código r1 #1: con sólo «Ver cuentas» el aviso entra (nada que revisar), pero no le quita la comanda a la pantalla de cocina.
  it.each([
    ['quien manda rondas', ['orders:read', 'orders:create'], false],
    ['quien cobra', ['orders:read', 'payments:create'], false],
    ['quien cambia cuentas', ['orders:read', 'orders:update'], false],
    ['quien sólo ve cuentas', ['orders:read'], true],
  ])('«salió en papel» de %s ⇒ ACKED', async (_quien, tiene, soloNota) => {
    const params = baseParams([
      { id: 'k1', type: 'KDS_TICKET_MARK', payload: { sourceKey: 'round:rk-1:st-1', action: 'FALLBACK_PRINTED' } },
    ])
    params.authorizeIntent.mockImplementation((_intent: any, permission: string) => tiene.includes(permission))
    const [ack] = await processIntents(params)
    expect(ack.status).toBe('ACKED')
    expect(markKitchenTicketMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'FALLBACK_PRINTED', soloNota }))
  })
})

describe('preparation replay and financial FIFO', () => {
  let preparation: jest.SpyInstance
  const progress = (id: string, seq: number) => ({
    id,
    seq,
    type: 'KDS_ITEM_PROGRESS',
    staffId: STAFF,
    payload: { orderId: 'order-1', action: 'START', items: [{ id: 'line-1', quantity: 1, expectedRevision: 0 }] },
  })
  const cash = (id: string, seq: number) => ({
    id,
    seq,
    type: 'PAY_CASH',
    staffId: STAFF,
    payload: { orderId: 'order-1', amountCents: 80 },
  })
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.delete as jest.Mock).mockResolvedValue({})
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(orderMobileService.payCashOrder as jest.Mock).mockReset().mockResolvedValue({ paymentId: 'payment-1' })
    preparation = jest.spyOn(kitchenPreparation, 'applyKitchenPreparation').mockResolvedValue({ orderId: 'order-1', items: [] })
    ;(prisma.kdsOrder.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
  })
  afterEach(() => preparation.mockRestore())

  it.each([{ sourceKey: 'round:offline-1:station-1' }, { localOrderId: 'offline-order-1' }])(
    'a provisional account reference delegates validation and remains retryable: %j',
    async reference => {
      preparation.mockRejectedValue(Object.assign(new Error('La comanda sigue pendiente'), { code: 'PREPARATION_DEPENDENCY_PENDING' }))
      const intent = {
        ...progress('prep-provisional', 1),
        payload: {
          ...reference,
          action: 'START',
          items: [{ externalId: 'sync:offline-1:0', sourceKey: 'round:offline-1:station-1', quantity: 1, expectedRevision: 0 }],
        },
      }
      const [ack] = await processIntents(baseParams([intent]))
      expect(ack).toMatchObject({ status: 'RETRY', errorCode: 'PREPARATION_DEPENDENCY_PENDING' })
      expect(preparation).toHaveBeenCalledWith(VENUE, '', expect.objectContaining({ items: intent.payload.items }), STAFF, intent.id)
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    },
  )

  it('resolves an authored kitchen source only inside the current venue', async () => {
    ;(prisma.kdsOrder.findFirst as jest.Mock).mockResolvedValue({ orderId: 'order-1' })
    const intent = {
      ...progress('prep-by-source', 1),
      payload: { ...progress('p', 1).payload, orderId: undefined, sourceKey: 'round:r1:s1' },
    }
    const [ack] = await processIntents(baseParams([intent]))
    expect(ack.status).toBe('ACKED')
    expect(prisma.kdsOrder.findFirst).toHaveBeenCalledWith({
      where: { venueId: VENUE, sourceKey: 'round:r1:s1' },
      select: { orderId: true },
    })
    expect(preparation).toHaveBeenCalledWith(VENUE, 'order-1', expect.anything(), STAFF, intent.id)
  })
  // D17 (founder, 20-nov): «La cocina puede liberar tiempos desde su pantalla». La cocina (sin orders:create) libera la mesa de
  // cualquier mesero; el SERVIDOR lo vuelve a medir dentro de la operación (7º argumento). Apagado: se rechaza como siempre.
  describe('D17 · liberar desde la cocina', () => {
    const release = (id: string) => ({
      ...progress(id, 1),
      createdAtLocal: 1_700_000_000_000,
      payload: { orderId: 'order-1', action: 'RELEASE', items: [{ id: 'line-1', quantity: 1, expectedRevision: 0 }] },
    })
    const cocina = () => ({
      ...baseParams([release('rel-1')]),
      authorizeIntent: jest.fn((_intent: any, permission: string) => permission === 'orders:update'),
    })
    beforeEach(() => {
      ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
      ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
        tableId: 't1',
        servedById: 'staff-otro',
        servedBy: { firstName: 'Juan', lastName: 'Pérez' },
      })
    })

    it('la cocina libera la mesa de otro mesero; el interruptor lo revisa la operación (7º argumento)', async () => {
      const [ack] = await processIntents(cocina())
      expect(ack.status).toBe('ACKED')
      expect(preparation).toHaveBeenCalledWith(VENUE, 'order-1', expect.anything(), STAFF, 'rel-1', true)
    })

    it('apagado: la operación lo rechaza y queda visible (KITCHEN_RELEASE_DISABLED), sin reintento eterno', async () => {
      preparation.mockRejectedValue(
        Object.assign(new Error('Este negocio ya no deja liberar tiempos desde la cocina.'), { code: 'KITCHEN_RELEASE_DISABLED' }),
      )
      const [ack] = await processIntents(cocina())
      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'KITCHEN_RELEASE_DISABLED' })
    })

    it('un gerente desde la pantalla de cocina (marca COCINA) también pasa por el interruptor', async () => {
      const desdeLaCocina = { ...release('rel-3'), payload: { ...release('rel-3').payload, origen: 'COCINA' } }
      const [ack] = await processIntents(baseParams([desdeLaCocina]))
      expect(ack.status).toBe('ACKED')
      expect(preparation).toHaveBeenCalledWith(VENUE, 'order-1', expect.anything(), STAFF, 'rel-3', true)
    })

    it('la caja (con orders:create) sigue con la propiedad de mesa de siempre', async () => {
      const [ack] = await processIntents(baseParams([release('rel-2')]))
      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
      expect(preparation).not.toHaveBeenCalled()
    })
  })

  it.each([
    { action: 'START', items: [{ id: 'canonical-line', quantity: 1, expectedRevision: 0 }] },
    { action: 'START', items: [{ externalId: 'e1', sourceKey: 'round:r1:s1', quantity: 0, expectedRevision: 0 }] },
  ])('a missing account never makes canonical or malformed selection retry forever: %j', async command => {
    const [ack] = await processIntents(baseParams([{ ...progress('prep-invalid', 1), payload: { sourceKey: 'round:r1:s1', ...command } }]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(preparation).not.toHaveBeenCalled()
  })
  it('a provisional account still receives the authoritative Pro rejection', async () => {
    preparation.mockRejectedValue(Object.assign(new Error('Requiere Pro'), { code: 'FEATURE_ACCESS_REQUIRED' }))
    const [ack] = await processIntents(
      baseParams([
        {
          ...progress('prep-free', 1),
          payload: {
            sourceKey: 'round:r1:s1',
            action: 'START',
            items: [{ externalId: 'e1', sourceKey: 'round:r1:s1', quantity: 1, expectedRevision: 0 }],
          },
        },
      ]),
    )
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'FEATURE_ACCESS_REQUIRED' })
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
  })
  it.each(['PREPARATION_DEPENDENCY_PENDING', 'PREPARATION_REVISION_PENDING'])(
    '%s remains pending without a terminal rejection',
    async code => {
      preparation.mockRejectedValue(Object.assign(new Error('Esperando una acción anterior'), { code }))
      const [ack] = await processIntents(baseParams([progress('prep-1', 1)]))
      expect(ack).toMatchObject({ id: 'prep-1', status: 'RETRY', errorCode: code })
      expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalled()
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    },
  )
  // hz:f9598584:D1 (auditorías r3 y r4): lo que espera su comanda ya no detiene a las demás mesas del aparato. Se contesta al final porque
  // las apps dejan de leer en el primer RETRY. El tope sólo limpia, y cuenta desde que el SERVIDOR lo vio (el toque fue hace 60 h).
  it.each([
    ['PREPARATION_DEPENDENCY_PENDING', null, ['prep-2:ACKED', 'prep-1:RETRY']],
    ['PREPARATION_DEPENDENCY_PENDING', 6, ['prep-2:ACKED', 'prep-1:RETRY']],
    ['PREPARATION_REVISION_PENDING', 6, ['prep-2:ACKED', 'prep-1:RETRY']],
    ['PREPARATION_DEPENDENCY_PENDING', 8, ['prep-1:REJECTED', 'prep-2:ACKED']],
    ['P2024', 8, ['prep-1:RETRY']], // la base ocupada sí detiene su carril
  ])('%s esperando aquí desde hace %s días → %j', async (code, dias, esperado) => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockImplementation(async ({ where }) =>
      dias !== null && where.venueId_idempotencyKey.idempotencyKey.startsWith('espera:')
        ? { createdAt: new Date(Date.now() - dias * 86_400_000) }
        : null,
    )
    preparation.mockRejectedValueOnce(Object.assign(new Error('Esperando'), { code }))
    const viejo = { ...progress('prep-1', 1), createdAtLocal: Date.now() - 60 * 3_600_000 }
    const acks = await processIntents(baseParams([viejo, progress('prep-2', 2)] as any))
    expect(acks.map(a => `${a.id}:${a.status}`)).toEqual(esperado)
    // La app sólo sigue con el lote siguiente si TODO lo que espera trae esta marca.
    const espera = acks.find(a => a.status === 'RETRY')
    if (espera) expect(espera.details).toEqual(code === 'P2024' ? undefined : { waitsAlone: true })
  })
  // Auditoría r5 #3: la que contaba con una marca rechazada del mismo producto se rechaza con ella; la de otro producto sigue esperando.
  it('una marca que dependía de otra ya rechazada se rechaza; la de otro producto espera', async () => {
    const de = (id: string, seq: number, producto: string, expectedRevision: number) => ({
      ...progress(id, seq),
      payload: { orderId: 'o1', action: 'READY', items: [{ id: producto, quantity: 1, expectedRevision }] },
    })
    const falla = (code: string) => Object.assign(new Error(code), { code })
    preparation
      .mockRejectedValueOnce(falla('PREPARATION_CONFLICT'))
      .mockRejectedValueOnce(falla('PREPARATION_REVISION_PENDING'))
      .mockRejectedValueOnce(falla('PREPARATION_REVISION_PENDING'))
    const acks = await processIntents(baseParams([de('a', 1, 'flan', 0), de('b', 2, 'flan', 2), de('c', 3, 'café', 2)] as any))
    expect(acks.map(a => [a.id, a.status, a.errorCode])).toEqual([
      ['a', 'REJECTED', 'PREPARATION_CONFLICT'],
      ['b', 'REJECTED', 'PREPARATION_CONFLICT'],
      ['c', 'RETRY', 'PREPARATION_REVISION_PENDING'],
    ])
  })
  // Auditoría r6 #1: otra caja ya hizo ese «Liberar» (la fila va más adelante); lo que falta viene de otro aparato: «Entregar» espera.
  it('si la marca rechazada ya la había hecho otro aparato, la siguiente espera en vez de rechazarse', async () => {
    const de = (id: string, seq: number, expectedRevision: number) => ({
      ...progress(id, seq),
      payload: { orderId: 'o1', action: 'READY', items: [{ id: 'flan', quantity: 1, expectedRevision }] },
    })
    preparation
      .mockRejectedValueOnce(new ConflictError('Otro compañero', 'PREPARATION_CONFLICT', { id: 'flan', preparationRevision: 3 }))
      .mockRejectedValueOnce(Object.assign(new Error('Esperando'), { code: 'PREPARATION_REVISION_PENDING' }))
    const acks = await processIntents(baseParams([de('liberar', 1, 0), de('entregar', 2, 5)] as any))
    expect(acks.map(a => `${a.id}:${a.status}`)).toEqual(['liberar:REJECTED', 'entregar:RETRY'])
  })
  it('si no se pudo anotar la espera, detiene su carril como siempre', async () => {
    ;(prisma.posSyncIntent.createMany as jest.Mock).mockRejectedValueOnce(new Error('sin base'))
    preparation.mockRejectedValueOnce(Object.assign(new Error('Esperando'), { code: 'PREPARATION_DEPENDENCY_PENDING' }))
    const acks = await processIntents(baseParams([progress('prep-1', 1), progress('prep-2', 2)]))
    expect(acks.map(a => `${a.id}:${a.status}`)).toEqual(['prep-1:RETRY'])
    expect(acks[0].details).toBeUndefined()
  })
  it('preparation retry pauses later preparation while both later cash payments still replay', async () => {
    preparation.mockRejectedValue(Object.assign(new Error('Pool ocupado'), { code: 'P2024' }))
    const acks = await processIntents(baseParams([progress('prep-1', 1), cash('cash-2', 2), progress('prep-3', 3), cash('cash-4', 4)]))
    expect(acks.map(a => [a.id, a.status])).toEqual([
      ['prep-1', 'RETRY'],
      ['cash-2', 'ACKED'],
      ['cash-4', 'ACKED'],
    ])
    expect(preparation).toHaveBeenCalledTimes(1)
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(2)
  })
  it('cash retry preserves financial FIFO while independent preparation can replay', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(Object.assign(new Error('Pool ocupado'), { code: 'P2024' }))
    const acks = await processIntents(baseParams([cash('cash-1', 1), progress('prep-2', 2), cash('cash-3', 3)]))
    expect(acks.map(a => [a.id, a.status])).toEqual([
      ['cash-1', 'RETRY'],
      ['prep-2', 'ACKED'],
    ])
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
    expect(preparation).toHaveBeenCalledTimes(1)
  })
  it('a newer preparation sequence does not invalidate an earlier financial sequence', async () => {
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockImplementation(async ({ where }: any) =>
      where.type?.notIn?.includes('KDS_ITEM_PROGRESS') ? null : { seq: 10 },
    )
    const [ack] = await processIntents(baseParams([cash('cash-5', 5)]))
    expect(ack).toMatchObject({ id: 'cash-5', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
  })
  it('a newer financial sequence does not invalidate an earlier preparation sequence', async () => {
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockImplementation(async ({ where }: any) =>
      where.type === 'KDS_ITEM_PROGRESS' ? null : { seq: 50 },
    )
    const [ack] = await processIntents(baseParams([progress('prep-10', 10)]))
    expect(ack).toMatchObject({ id: 'prep-10', status: 'ACKED' })
    expect(preparation).toHaveBeenCalledTimes(1)
  })
  it('still rejects a preparation sequence already used in its own lane', async () => {
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 10 })
    const [ack] = await processIntents(baseParams([progress('prep-9', 9)]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'STALE_DEVICE_SEQUENCE' })
    expect(preparation).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })
  it('a processing preparation pauses its own lane without repeating its effect or blocking cash', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValueOnce({
      status: 'PROCESSING',
      type: 'KDS_ITEM_PROGRESS',
      venueId: VENUE,
      staffId: STAFF,
      deviceId: DEVICE,
      createdAt: new Date(),
    })
    const acks = await processIntents(baseParams([progress('prep-1', 1), cash('cash-2', 2), progress('prep-3', 3)]))
    expect(acks.map(a => [a.id, a.status])).toEqual([
      ['prep-1', 'RETRY'],
      ['cash-2', 'ACKED'],
    ])
    expect(preparation).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
  })
  it('a preparation reservation failure pauses only preparation', async () => {
    ;(prisma.posSyncIntent.create as jest.Mock).mockRejectedValueOnce({ code: 'P2024' })
    const acks = await processIntents(baseParams([progress('prep-1', 1), cash('cash-2', 2), progress('prep-3', 3)]))
    expect(acks.map(a => [a.id, a.status])).toEqual([
      ['prep-1', 'RETRY'],
      ['cash-2', 'ACKED'],
    ])
    expect(preparation).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
  })
  it('obsolete preparation remains a visible terminal conflict', async () => {
    preparation.mockRejectedValue(Object.assign(new Error('Otro compañero cambió el producto'), { code: 'PREPARATION_CONFLICT' }))
    const [ack] = await processIntents(baseParams([progress('prep-1', 1)]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PREPARATION_CONFLICT' })
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
  })
})

describe('Retoma con huella transaccional tras una caída del servidor (plan 2026-10-13-sync-retoma-por-llave v3)', () => {
  const MARCA = { protocolo: 'huella-v1', retomable: true }
  const reserva = (type: string, id: string, ageMs: number, resultJson: unknown = MARCA, extra: Record<string, unknown> = {}) => ({
    venueId: VENUE,
    deviceId: DEVICE,
    staffId: STAFF,
    seq: 9,
    type,
    idempotencyKey: id,
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - ageMs),
    resultJson,
    ...extra,
  })
  const pago = (id = 'i-pay') => ({ id, seq: 9, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: 5000 } })
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockReset().mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockReset().mockResolvedValue({ count: 1 })
    ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockReset().mockResolvedValue({ count: 1 })
    ;(prisma.order.findFirst as jest.Mock)
      .mockReset()
      .mockResolvedValue({ id: 'order-9', orderNumber: 'ORD-9', version: 3, status: 'PENDING', total: 120 })
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(prisma.payment.findUnique as jest.Mock).mockReset().mockResolvedValue(null)
    ;(tableService.assignTable as jest.Mock)
      .mockReset()
      .mockResolvedValue({ order: { id: 'order-1', orderNumber: 'ORD-1', version: 1 }, isNewOrder: true })
    ;(orderMobileService.payCashOrder as jest.Mock).mockReset().mockResolvedValue({ paymentId: 'payment-1', amount: 5000, tipAmount: 0 })
    ;(orderMobileService.cancelOrder as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockReset().mockResolvedValue({ version: 4, total: 120 })
  })

  it('una reserva nueva de un tipo retomable nace con su marca y con su turno explícito', async () => {
    await processIntents(baseParams([pago()]))
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: 'PROCESSING', createdAt: expect.any(Date), resultJson: MARCA }),
    })
  })

  // hz:a3cf9914:D23: con la lista de lo que veía la caja lleva recibo por toque, así que se puede retomar; sin lista, como siempre.
  it.each([
    ['con lista de lo que veía la caja', { baseItemIds: [] }, MARCA],
    ['sin lista', {}, undefined],
  ])('APPLY_DISCOUNT %s: su reserva nace con marca sólo si lleva recibo por toque', async (_caso, extra, marca) => {
    await processIntents(
      baseParams([{ id: 'i-desc', seq: 9, type: 'APPLY_DISCOUNT', payload: { orderId: 'order-9', discountId: 'cortesia-1', ...extra } }]),
    )
    expect((prisma.posSyncIntent.create as jest.Mock).mock.calls[0][0].data.resultJson).toEqual(marca)
  })

  // hz:5bda0b30:D3: la ronda con combos es UNA transacción (como la normal) y deja su huella adentro: se retoma igual.
  it('ADD_ITEMS con promoción nace retomable, como cualquier ronda', async () => {
    await processIntents(
      baseParams([
        {
          id: 'i-promo',
          seq: 9,
          type: 'ADD_ITEMS',
          payload: { orderId: 'order-9', items: [{ promotionRef: { promotionId: 'p', promotionInstanceId: 'x', selections: [] } }] },
        },
      ]),
    )
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ resultJson: { protocolo: 'huella-v1', retomable: true } }),
    })
  })

  it('la huella se deja DENTRO de la transacción del efecto y condicionada al turno', async () => {
    let huellaWhere: unknown
    ;(orderMobileService.payCashOrder as jest.Mock).mockImplementation(async (_v: string, _o: string, input: any) => {
      const tx = { posSyncIntent: { updateMany: jest.fn(async (args: any) => ((huellaWhere = args.where), { count: 1 })) } }
      await input.dentroDeLaTx(tx, { orderId: 'order-9', paymentId: 'payment-1' })
      expect(tx.posSyncIntent.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ idempotencyKey: 'i-pay', status: 'PROCESSING', createdAt: expect.any(Date) }),
        data: { resultJson: { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } } },
      })
      return { paymentId: 'payment-1' }
    })
    const [ack] = await processIntents(baseParams([pago()]))
    expect(ack).toMatchObject({ status: 'ACKED' })
    expect(huellaWhere).toBeDefined()
  })

  it('si el ejecutor perdió su turno, la huella lanza ReservaPerdida (revierte su transacción) y contesta lo vigente', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockImplementation(async (_v: string, _o: string, input: any) => {
      await input.dentroDeLaTx(
        { posSyncIntent: { updateMany: jest.fn(async () => ({ count: 0 })) } },
        { orderId: 'order-9', paymentId: 'p' },
      )
      return { paymentId: 'nunca' }
    })
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...reserva('PAY_CASH', 'i-pay', 0), status: 'ACKED', resultJson: { paymentId: 'payment-del-otro' } })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'ACKED', result: { paymentId: 'payment-del-otro' } })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'ACKED' }) }),
    )
  })

  it('OPEN_TABLE sin huella de hace 61 s se retoma: CAS sobre lo leído, se ejecuta una vez y cierra con el turno nuevo', async () => {
    const fila = reserva('OPEN_TABLE', 'i-open', 61_000)
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(fila)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue({ seq: 9 }) // su propia seq: no la frena el fence

    const [ack] = await processIntents(
      baseParams([{ id: 'i-open', seq: 9, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-1' } }]),
    )

    expect(ack).toMatchObject({ status: 'ACKED', result: expect.objectContaining({ orderId: 'order-1', localOrderId: 'local-1' }) })
    expect(prisma.posSyncIntent.updateMany).toHaveBeenNthCalledWith(1, {
      where: { venueId: VENUE, idempotencyKey: 'i-open', status: 'PROCESSING', createdAt: fila.createdAt, resultJson: { equals: MARCA } },
      data: { createdAt: expect.any(Date) },
    })
    const turnoNuevo = (prisma.posSyncIntent.updateMany as jest.Mock).mock.calls[0][0].data.createdAt
    expect(tableService.assignTable).toHaveBeenCalledTimes(1)
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: turnoNuevo }),
        data: expect.objectContaining({ status: 'ACKED' }),
      }),
    )
  })

  it('OPEN_TABLE CON huella → ACK con ESA cuenta, sin volver a admitir (aunque la mesa hoy tenga otra)', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
      reserva('OPEN_TABLE', 'i-open', 61_000, { ...MARCA, huella: { orderId: 'order-A', isNewOrder: true } }),
    )
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ orderNumber: 'ORD-A', version: 2, total: 0 })

    const [ack] = await processIntents(
      baseParams([{ id: 'i-open', seq: 9, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-1' } }]),
    )

    expect(ack).toMatchObject({
      status: 'ACKED',
      result: { orderId: 'order-A', orderNumber: 'ORD-A', isNewOrder: true, localOrderId: 'local-1' },
    })
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('ADD_ITEMS CON huella → ACK con esa cuenta sin re-ejecutar (una división pudo mover sus renglones)', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
      reserva('ADD_ITEMS', 'i-add', 90_000, { ...MARCA, huella: { orderId: 'order-9' } }),
    )

    const [ack] = await processIntents(
      baseParams([{ id: 'i-add', seq: 9, type: 'ADD_ITEMS', payload: { orderId: 'order-9', items: [{ productId: 'p1', quantity: 2 }] } }]),
    )

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: 'order-9', version: 3, total: 120 } })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('PAY_CASH CON huella se re-ejecuta: la salida idempotente de payCashOrder devuelve ese pago', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
      reserva('PAY_CASH', 'i-pay', 90_000, { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } }),
    )

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'ACKED', result: expect.objectContaining({ paymentId: 'payment-1' }) })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(VENUE, 'order-9', expect.objectContaining({ idempotencyKey: 'i-pay' }))
  })

  it('CANCEL_ORDER CON huella → OUTCOME_UNKNOWN (sus efectos posteriores pudieron faltar), sin volver a cancelar', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
      reserva('CANCEL_ORDER', 'i-cancel', 70_000, { ...MARCA, huella: { orderId: 'order-9' } }),
    )

    const [ack] = await processIntents(baseParams([{ id: 'i-cancel', seq: 9, type: 'CANCEL_ORDER', payload: { orderId: 'order-9' } }]))

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' })
    expect(orderMobileService.cancelOrder).not.toHaveBeenCalled()
  })

  it('CANCEL_ORDER SIN huella se retoma y sí cancela', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('CANCEL_ORDER', 'i-cancel', 70_000))

    const [ack] = await processIntents(baseParams([{ id: 'i-cancel', seq: 9, type: 'CANCEL_ORDER', payload: { orderId: 'order-9' } }]))

    expect(ack).toMatchObject({ status: 'ACKED' })
    expect(orderMobileService.cancelOrder).toHaveBeenCalledTimes(1)
  })

  it('una reserva ANTERIOR al protocolo (sin marca) no se retoma: a los 5 min queda en revisión como hoy', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 6 * 60_000, null))

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  // Reservas nacidas antes de hz:5bda0b30:D3 (ronda con combos en varias transacciones): siguen sin retomarse.
  it('ADD_ITEMS marcado NO retomable (promoción en el original) no se retoma aunque el reenvío ya no la traiga', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
      reserva('ADD_ITEMS', 'i-add', 6 * 60_000, { protocolo: 'huella-v1', retomable: false }),
    )

    const [ack] = await processIntents(
      baseParams([{ id: 'i-add', seq: 9, type: 'ADD_ITEMS', payload: { orderId: 'order-9', items: [{ productId: 'p1', quantity: 1 }] } }]),
    )

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' })
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('CAS perdido: otro request ya la retomó → no se ejecuta y contesta lo que hay en la fila', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(reserva('PAY_CASH', 'i-pay', 90_000))
      .mockResolvedValueOnce(reserva('PAY_CASH', 'i-pay', 1_000))
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

    const acks = await processIntents(baseParams([pago(), { ...pago('i-next'), seq: 10 }]))

    expect(acks).toEqual([expect.objectContaining({ id: 'i-pay', status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' })])
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it('cierre con dueño perdido: otro cerró la reserva → se contesta la fila, no el resultado propio', async () => {
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...reserva('PAY_CASH', 'i-pay', 0), status: 'ACKED', resultJson: { paymentId: 'payment-del-otro' } })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'ACKED', result: { paymentId: 'payment-del-otro' } })
  })

  it('RETRY con huella ya escrita NO borra la reserva (el efecto ocurrió); sin huella sí la libera', async () => {
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(Object.assign(new Error('timeout'), { code: 'P2028' }))
    await processIntents(baseParams([pago()]))
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        idempotencyKey: 'i-pay',
        status: 'PROCESSING',
        createdAt: expect.any(Date),
        resultJson: { equals: MARCA },
      }),
    })
  })

  it('re-ejecutable de 30 s sigue en RETRY INTENT_IN_PROGRESS (el dueño puede seguir vivo)', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 30_000))

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it.each([
    { cual: 'otro aparato', extra: { deviceId: 'device-b' } },
    { cual: 'otra persona', extra: { staffId: 'staff-ana' } },
    { cual: 'otra secuencia', extra: { seq: 3 } },
  ])('una petición de $cual NO toca la fila: REJECTED sin persistir y la reserva queda para su dueño', async ({ extra }) => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 90_000, MARCA, extra))

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  // La unión o el descuento entró por su POST, se perdió la respuesta y la cola lo reenvía con OTRA persona en sesión: manda su recibo.
  describe.each([
    {
      type: 'MERGE_ORDERS',
      payload: { orderId: 'order-9', sourceOrderId: 'order-8', porCuenta: true },
      recibo: {
        action: 'mergeOrders',
        refs: { orderId: 'order-9', sourceOrderId: 'order-8' },
        data: {
          target: { id: 'order-9', orderNumber: 'ORD-9', total: 120, version: 3 },
          merged: { id: 'order-8', orderNumber: 'ORD-8', items: 1 },
          tableFreed: false,
        },
      },
      result: { orderId: 'order-9', mergedFromOrderId: 'order-8', version: 3 },
    },
    {
      type: 'APPLY_DISCOUNT',
      payload: { orderId: 'order-9', discountId: 'cortesia-1', baseItemIds: ['item-a'] },
      recibo: {
        action: 'applyOrderDiscount',
        refs: { orderId: 'order-9', discountId: 'cortesia-1' },
        data: {
          subtotal: 120,
          discountAmount: 12,
          serviceChargeAmount: 0,
          total: 108,
          version: 3,
          orderDiscountId: 'od-1',
          name: 'Cortesía',
          amount: 12,
        },
      },
      result: { orderId: 'order-9', version: 3 },
    },
  ])('$type con recibo por toque, reservado por otra persona', ({ type, payload, recibo, result }) => {
    const TABLETA = '3f2c9a10-7b4d-4e5f-8a61-0c1d2e3f4a5b'
    const TOQUE = '9b1d2c3e-4f50-4a61-8b72-9c0d1e2f3a4b'
    const reenviar = async (conRecibo: boolean) => {
      const filas: Record<string, unknown> = {
        [TOQUE]: reserva(type, TOQUE, 90_000, MARCA, { deviceId: TABLETA, staffId: 'staff-ana' }),
        ...(conRecibo && {
          [`http:v1:${TOQUE}`]: {
            deviceId: TABLETA,
            resultJson: {
              protocol: 'HTTP_OP_V1',
              action: recibo.action,
              outcome: 'APPLIED',
              request: { originalActorId: 'staff-ana', deviceId: TABLETA, refs: recibo.refs, payloadHash: 'a'.repeat(64) },
              affectedRefs: [],
              originalResponse: { status: 200, body: { success: true, data: recibo.data } },
            },
          },
        }),
      }
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockImplementation(
        async ({ where }: any) => filas[where.venueId_idempotencyKey.idempotencyKey] ?? null,
      )
      const [ack] = await processIntents({ ...baseParams([{ id: TOQUE, seq: 9, type, payload }]), deviceId: TABLETA })
      // Con recibo o sin él, la reserva queda para su dueño: ni se toma ni se vuelve a ejecutar.
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
      return ack
    }

    it('si su recibo dice «aplicada», se contesta con él: nunca «necesita revisión»', async () => {
      expect(await reenviar(true)).toEqual({ id: TOQUE, status: 'ACKED', result })
    })

    it('control: sin recibo aplicado, REJECTED ACTOR_MISMATCH como siempre', async () => {
      expect(await reenviar(false)).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    })
  })

  it('sin permiso vigente NO se toca la fila: REJECTED sin persistir', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 90_000))
    const params = baseParams([pago()])
    params.authorizeIntent.mockReturnValue(false)

    const [ack] = await processIntents(params)

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  it.each([
    { ageMs: 2 * 60_000, status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' },
    { ageMs: 6 * 60_000, status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' },
  ])('SPLIT_ORDER (sin huella transaccional) conserva la regla de hoy: $ageMs ms → $errorCode', async ({ ageMs, status, errorCode }) => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('SPLIT_ORDER', 'i-split', ageMs, null))

    const [ack] = await processIntents(baseParams([{ id: 'i-split', seq: 9, type: 'SPLIT_ORDER', payload: { orderId: 'order-9' } }]))

    expect(ack).toMatchObject({ status, errorCode })
  })

  it('el timeout a OUTCOME_UNKNOWN va condicionado a lo leído: si otro ya cerró, se contesta lo vigente', async () => {
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(reserva('SPLIT_ORDER', 'i-split', 6 * 60_000, null))
      .mockResolvedValueOnce({ ...reserva('SPLIT_ORDER', 'i-split', 0, null), status: 'ACKED', resultJson: { orderId: 'order-9' } })

    const [ack] = await processIntents(baseParams([{ id: 'i-split', seq: 9, type: 'SPLIT_ORDER', payload: { orderId: 'order-9' } }]))

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: 'order-9' } })
  })

  it('una fila de OTRO tipo con la misma llave no se retoma NI se cierra: la reserva (y su huella) queda para su dueño', async () => {
    const conHuella = { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } }
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 6 * 60_000, conHuella))

    const [ack] = await processIntents(
      baseParams([{ id: 'i-pay', seq: 9, type: 'ADD_ITEMS', payload: { orderId: 'order-9', items: [{ productId: 'p1', quantity: 1 }] } }]),
    )

    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'INTENT_TYPE_MISMATCH' })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
    expect(orderTpvService.addItemsToOrder).not.toHaveBeenCalled()
  })

  it('PAY_CASH retomado CON huella: un RETRY transitorio NO borra la reserva (la huella es la prueba del cobro)', async () => {
    const conHuella = { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } }
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 90_000, conHuella))
    ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(Object.assign(new Error('timeout'), { code: 'P2028' }))

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'RETRY' })
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
  })

  it('PAY_CASH retomado CON huella: el cobro que ya existe se contesta aunque hoy la mesa sea de otro mesero', async () => {
    const conHuella = { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } }
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(reserva('PAY_CASH', 'i-pay', 90_000, conHuella))
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-luis',
      servedBy: { firstName: 'Luis', lastName: 'M' },
    })
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue({ orderId: 'order-9', status: 'COMPLETED', type: 'REGULAR' })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'ACKED', result: { paymentId: 'payment-1' } })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
    expect(prisma.payment.findUnique).toHaveBeenCalledWith({
      where: { venueId_idempotencyKey: { venueId: VENUE, idempotencyKey: 'i-pay' } },
      select: { orderId: true, status: true, type: true },
    })
  })

  it('🔴 R2-6: el PAY_CASH sin pago previo en mesa ajena ya no se rechaza (es dinero capturado): se registra con la marca de la mesa ajena', async () => {
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(true)
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({
      tableId: 't1',
      servedById: 'staff-luis',
      servedBy: { firstName: 'Luis', lastName: 'M' },
    })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({ status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-9',
      expect.objectContaining({ mesaAjena: { ownerId: 'staff-luis', ownerName: 'Luis M' } }),
    )
  })

  // ─── D20 (hz:72be07e6:D20): el cobro de la llave YA está en la base ─────────────────────────────────────────────────────
  // El servidor cayó tras guardar el cobro y antes de cerrar la reserva (queda PROCESSING con su huella). El MISMO aparato lo
  // reenvía con otra persona en sesión o sin el permiso de hoy: antes contestaba REJECTED y la TPV/el POS lo mandaban a «Acciones
  // rechazadas» siendo dinero registrado. Ahora se contesta con ESE cobro (sólo devolver, nunca crear) y se cierra la reserva.
  describe('D20 · el cobro de la llave ya está en la base', () => {
    const conHuella = { ...MARCA, huella: { orderId: 'order-9', paymentId: 'payment-1' } }
    const cobroGuardado = { id: 'payment-1', orderId: 'order-9', status: 'COMPLETED', type: 'REGULAR' }
    const respuestaDelCobro = {
      paymentId: 'payment-1',
      orderId: 'order-9',
      orderNumber: 'ORD-9',
      amount: 5000,
      tipAmount: 0,
      changeCents: 0,
      cashRetainedCents: 5000,
      method: 'CASH',
      status: 'COMPLETED',
      digitalReceipt: { accessKey: 'k', receiptUrl: 'https://r', autofacturaAvailable: false },
      remainingBalanceCents: 0,
      orderPaymentStatus: 'PAID',
      orderTotalCents: 5000,
      totalPaidCents: 5000,
    }
    const ackEsperado = {
      id: 'i-pay',
      status: 'ACKED',
      result: {
        orderId: 'order-9',
        paymentId: 'payment-1',
        orderNumber: 'ORD-9',
        digitalReceipt: { accessKey: 'k', receiptUrl: 'https://r', autofacturaAvailable: false },
        amount: 5000,
        tipAmount: 0,
        changeCents: 0,
        cashRetainedCents: 5000,
        method: 'CASH',
        remainingBalanceCents: 0,
        orderPaymentStatus: 'PAID',
        orderTotalCents: 5000,
        totalPaidCents: 5000,
      },
    }
    beforeEach(() => {
      ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(cobroGuardado)
      ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue(respuestaDelCobro)
    })

    it.each([
      // El recibo digital sólo a quien cobró: a otra persona del aparato le llega sin él.
      { cual: 'otra persona en el mismo aparato', extra: { staffId: 'staff-ana' }, permiso: true, actor: 'staff-ana', recibo: false },
      { cual: 'otra secuencia en el mismo aparato', extra: { seq: 3 }, permiso: true, actor: STAFF, recibo: true },
      { cual: 'el mismo dueño sin el permiso de hoy', extra: {}, permiso: false, actor: STAFF, recibo: true },
    ])('$cual ⇒ ACKED con ESE cobro, sin cobrar de nuevo, y la reserva se cierra con él', async ({ extra, permiso, actor, recibo }) => {
      const fila = reserva('PAY_CASH', 'i-pay', 90_000, conHuella, extra)
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(fila)
      const params = baseParams([pago()])
      params.authorizeIntent.mockReturnValue(permiso)

      const [ack] = await processIntents(params)

      const esperado = recibo ? ackEsperado : { ...ackEsperado, result: { ...ackEsperado.result, digitalReceipt: null } }
      expect(ack).toEqual(esperado)
      // Sólo devolver: la bandera cierra el camino del pago nuevo y no viaja la huella (no hay transacción que marcar).
      expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
      const [venueArg, ordenArg, input] = (orderMobileService.payCashOrder as jest.Mock).mock.calls[0]
      expect([venueArg, ordenArg]).toEqual([VENUE, 'order-9'])
      expect(input).toMatchObject({
        amount: 5000,
        tip: 0,
        staffId: actor,
        idempotencyKey: 'i-pay',
        isOfflineReplay: true,
        soloDevolverElCobroDeLaLlave: true,
      })
      expect(input.dentroDeLaTx).toBeUndefined()
      // Contestar no escribe la reserva: sigue siendo de su dueño, y el recibo filtrado vale sólo para quien preguntó (Codex r2 #1).
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
    })

    it('Codex r4 #1: el importe se lee igual que al registrarlo (`[5000]` y texto numérico valen 5000)', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana' }),
      )

      const [ack] = await processIntents(
        baseParams([{ id: 'i-pay', seq: 9, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: [5000], tipCents: '0' } }]),
      )

      expect(ack).toMatchObject({ status: 'ACKED', result: { paymentId: 'payment-1' } })
      expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]).toMatchObject({ amount: 5000, tip: 0 })
    })

    it('D7: el cobro cayó en la cuenta aparte ⇒ el acuse nombra la cuenta pedida y la aparte, como la primera vez', async () => {
      const huellaD7 = { ...MARCA, huella: { orderId: 'order-aparte', paymentId: 'payment-1', cuentaOriginal: 'order-9' } }
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, huellaD7, { staffId: 'staff-ana' }),
      )
      ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue({ ...cobroGuardado, orderId: 'order-aparte' })
      ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ ...respuestaDelCobro, orderId: 'order-aparte' })

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({
        status: 'ACKED',
        result: { orderId: 'order-9', cuentaAparte: { orderId: 'order-aparte' }, paymentId: 'payment-1' },
      })
      expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][1]).toBe('order-aparte')
    })

    it('un mapa local del lote queda con la cuenta del cobro (localOrderId → orden del servidor)', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock)
        .mockResolvedValueOnce(reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana', localRef: 'local-9' }))
        .mockResolvedValue(null)

      const acks = await processIntents(
        baseParams([
          { id: 'i-pay', seq: 9, type: 'PAY_CASH', payload: { localOrderId: 'local-9', amountCents: 5000 } },
          { id: 'i-add', seq: 10, type: 'ADD_ITEMS', payload: { localOrderId: 'local-9', items: [{ productId: 'p1', quantity: 1 }] } },
        ]),
      )

      expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
      expect((orderTpvService.addItemsToOrder as jest.Mock).mock.calls[0][1]).toBe('order-9')
    })

    it('OTRO aparato con la misma llave ⇒ el rechazo de siempre: no se le enseña el cobro ni se toca la fila', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { deviceId: 'device-b' }),
      )

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
      expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    })

    it.each([
      { cual: 'la huella nombra otro pago', pagoEnBase: { ...cobroGuardado, id: 'payment-otro' } },
      { cual: 'el pago de la llave es de otra cuenta', pagoEnBase: { ...cobroGuardado, orderId: 'order-otra' } },
      { cual: 'el pago de la llave no se completó', pagoEnBase: { ...cobroGuardado, status: 'FAILED' } },
      { cual: 'la llave es de una devolución', pagoEnBase: { ...cobroGuardado, type: 'REFUND' } },
      { cual: 'no hay pago con la llave', pagoEnBase: null },
    ])('sin prueba del cobro ($cual) ⇒ el rechazo de siempre, sin llamar al cobro ni tocar la fila', async ({ pagoEnBase }) => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana' }),
      )
      ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(pagoEnBase)

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
      expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    })

    it('si el cobro ya no se puede devolver (409 de «sólo devolver») ⇒ el rechazo de siempre y la fila intacta', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana' }),
      )
      ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(
        new ConflictError('No hay un cobro registrado con esta llave en esta cuenta.', 'COBRO_DE_LA_LLAVE_NO_ENCONTRADO'),
      )

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    })

    it('una caída de base al leer el cobro ⇒ RETRY (transitorio), nunca un rechazo', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana' }),
      )
      ;(orderMobileService.payCashOrder as jest.Mock).mockRejectedValue(Object.assign(new Error('timeout'), { code: 'P2028' }))

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({ status: 'RETRY' })
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
      expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
    })

    it.each([
      { cual: 'SIN payload (Codex r2 #4)', intent: { id: 'i-pay', seq: 9, type: 'PAY_CASH' } },
      {
        // `Number()` sobre este objeto LANZA («Cannot convert object to primitive value»): antes de r3 tumbaba el lote con un 500.
        cual: 'con un importe que no se deja convertir (Codex r3 #1)',
        intent: { id: 'i-pay', seq: 9, type: 'PAY_CASH', payload: { orderId: 'order-9', amountCents: { valueOf: 1, toString: 1 } } },
      },
    ])('un reenvío $cual no truena el lote: el rechazo de siempre y el resto del lote sigue', async ({ intent }) => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock)
        .mockResolvedValueOnce(reserva('PAY_CASH', 'i-pay', 90_000, conHuella, { staffId: 'staff-ana' }))
        .mockResolvedValue(null)

      const acks = await processIntents(
        baseParams([
          intent,
          { id: 'i-add', seq: 10, type: 'ADD_ITEMS', payload: { orderId: 'order-9', items: [{ productId: 'p1', quantity: 1 }] } },
        ]),
      )

      expect(acks.map(a => [a.id, a.status, a.errorCode])).toEqual([
        ['i-pay', 'REJECTED', 'ACTOR_MISMATCH'],
        ['i-add', 'ACKED', undefined],
      ])
      expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    })

    it('control: sin huella (el cobro no ocurrió) otra persona sigue recibiendo ACTOR_MISMATCH y no se busca el pago', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('PAY_CASH', 'i-pay', 90_000, MARCA, { staffId: 'staff-ana' }),
      )

      const [ack] = await processIntents(baseParams([pago()]))

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
      expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    })

    it('control: otra operación (OPEN_TABLE) de otra persona con huella sigue en ACTOR_MISMATCH (sólo el cobro se devuelve)', async () => {
      ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(
        reserva('OPEN_TABLE', 'i-open', 90_000, { ...MARCA, huella: { orderId: 'order-1', isNewOrder: true } }, { staffId: 'staff-ana' }),
      )

      const [ack] = await processIntents(baseParams([{ id: 'i-open', seq: 9, type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
      expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
    })
  })

  it.each([
    { errorCode: 'ACTOR_MISMATCH', texto: 'La operación pertenece a otra sesión. Requiere revisión del gerente.' },
    { errorCode: 'PERMISSION_DENIED', texto: 'No tienes permiso para reproducir PAY_CASH.' },
    { errorCode: 'OUTCOME_UNKNOWN', texto: 'No se pudo confirmar si la operación terminó. Revisa la cuenta antes de repetirla.' },
    // D1 (Codex r3 #7): el descuento sobre una cuenta con abono repite el mismo texto de la primera vez.
    {
      errorCode: 'CUENTA_CON_ABONO',
      texto: 'Esa cuenta ya tenía un pago aplicado y no admitió el descuento. Revisa la cuenta antes de repetirlo.',
    },
    // D1 (Codex r4 #5): el descuento que esperaba a un cobro de la terminal no pierde su instrucción al repetirse.
    {
      errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      texto: 'Había un cobro con tarjeta en curso en la terminal para esa cuenta. Revisa la cuenta antes de repetirlo.',
    },
    { errorCode: 'ALGO_DEL_DOMINIO', texto: 'El servidor ya había rechazado esta operación. Revisa la cuenta antes de repetirla.' },
    { errorCode: null, texto: 'El servidor ya había rechazado esta operación. Revisa la cuenta antes de repetirla.' },
  ])('D20: el rechazo repetido ($errorCode) trae un texto en español, no viene vacío', async ({ errorCode, texto }) => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      ...reserva('PAY_CASH', 'i-pay', 0, null),
      status: 'REJECTED',
      errorCode,
    })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toEqual({ id: 'i-pay', status: 'REJECTED', errorCode: errorCode ?? undefined, message: texto, result: undefined })
  })

  it('D3: la cortesía de toda la cuenta (COMP_ORDER) repetida sobre una cuenta con abono habla de la cortesía, no del descuento', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      ...reserva('COMP_ORDER', 'i-comp', 0, null),
      status: 'REJECTED',
      errorCode: 'CUENTA_CON_ABONO',
    })

    const [ack] = await processIntents(
      baseParams([{ id: 'i-comp', seq: 9, type: 'COMP_ORDER', payload: { orderId: 'order-9', reason: 'x' } }]),
    )

    expect(ack).toMatchObject({
      status: 'REJECTED',
      errorCode: 'CUENTA_CON_ABONO',
      message: 'Esa cuenta ya tenía un pago aplicado y no admitió la cortesía. Revisa la cuenta antes de repetirla.',
    })
  })

  it('D3 (Codex r2 #5): un cargo por servicio repetido sobre una cuenta con abono habla del cargo, no del descuento', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      ...reserva('APPLY_SERVICE_CHARGE', 'i-cargo', 0, null),
      status: 'REJECTED',
      errorCode: 'CUENTA_CON_ABONO',
    })

    const [ack] = await processIntents(
      baseParams([{ id: 'i-cargo', seq: 9, type: 'APPLY_SERVICE_CHARGE', payload: { orderId: 'order-9', serviceChargeId: 'sc-1' } }]),
    )

    expect(ack).toMatchObject({
      status: 'REJECTED',
      message: 'Esa cuenta ya tenía un pago aplicado y no admitió el cargo por servicio. Revisa la cuenta antes de repetirlo.',
    })
  })

  it('D20: un ACKED repetido sigue igual que siempre (sin texto añadido)', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      ...reserva('PAY_CASH', 'i-pay', 0, null),
      status: 'ACKED',
      resultJson: { paymentId: 'payment-1' },
    })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toEqual({ id: 'i-pay', status: 'ACKED', errorCode: undefined, result: { paymentId: 'payment-1' } })
  })

  it('D20: quien perdió su cierre y encuentra la fila REJECTED también recibe el texto', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...reserva('PAY_CASH', 'i-pay', 0, null), status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN' })
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

    const [ack] = await processIntents(baseParams([pago()]))

    expect(ack).toMatchObject({
      status: 'REJECTED',
      errorCode: 'OUTCOME_UNKNOWN',
      message: 'No se pudo confirmar si la operación terminó. Revisa la cuenta antes de repetirla.',
    })
  })

  it('tras retomar, el resto del lote sigue en orden y usa la cuenta retomada', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValueOnce(reserva('OPEN_TABLE', 'i-open', 61_000)).mockResolvedValue(null)

    const acks = await processIntents(
      baseParams([
        { id: 'i-open', seq: 9, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: 'local-1' } },
        { id: 'i-add', seq: 10, type: 'ADD_ITEMS', payload: { localOrderId: 'local-1', items: [{ productId: 'p1', quantity: 1 }] } },
      ]),
    )

    expect(acks.map(a => [a.id, a.status])).toEqual([
      ['i-open', 'ACKED'],
      ['i-add', 'ACKED'],
    ])
    expect((orderTpvService.addItemsToOrder as jest.Mock).mock.calls[0][1]).toBe('order-1')
  })
})

describe('hz:1c2e2347:D7 · OPEN_TABLE con el PIN del gerente (Permisos 4e-5)', () => {
  const LOCAL = '7f0f9c1e-52a5-4d0a-9a51-0d6a3f1b2c3d'
  const TOKEN = 'b1c7a1de-0f43-4c1e-8f55-1f6f2a7e9d10'
  const MARCA = { protocolo: 'huella-v1', retomable: true }
  const abre = { id: 'i-pin', seq: 9, type: 'OPEN_TABLE', payload: { tableId: 't1', localOrderId: LOCAL, autorizacion: TOKEN } }
  const sinPermiso = (intents: any[]) => ({ ...baseParams(intents), authorizeIntent: jest.fn(() => false) })
  const buscarPin = prisma.permissionOverride.findFirst as jest.Mock
  const fila = {
    operationKey: `mesa:abrir:${LOCAL}`,
    permission: 'tables:update',
    requestedById: 'sv-juan',
    authorizedById: 'sv-gerente',
    expiresAt: new Date(0),
    consumedAt: null as Date | null,
    consumedRoute: null as string | null,
  }
  const abierta = (huella?: Record<string, unknown>) => ({
    venueId: VENUE,
    deviceId: DEVICE,
    staffId: STAFF,
    seq: 9,
    type: 'OPEN_TABLE',
    idempotencyKey: 'i-pin',
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - 61_000),
    resultJson: huella ? { ...MARCA, huella } : MARCA,
  })
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockReset().mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockReset().mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(tableService.assignTable as jest.Mock)
      .mockReset()
      .mockResolvedValue({ order: { id: 'order-1', orderNumber: 'ORD-1', version: 1 }, isNewOrder: true })
    buscarPin.mockReset().mockResolvedValue(fila)
    ;(prisma.staffVenue.findFirst as jest.Mock).mockReset().mockResolvedValue({ id: 'sv-juan' })
  })

  it('con un PIN que vale se aplica como si tuviera el permiso', async () => {
    const [ack] = await processIntents(sinPermiso([abre]))
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: 'order-1', localOrderId: LOCAL } })
    expect(tableService.assignTable).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['con permiso', (i: any[]) => baseParams(i), 'ACKED'],
    ['sin permiso', sinPermiso, 'REJECTED'],
  ])('sin `autorizacion`, %s: ni una consulta de más', async (_caso, params, status) => {
    const [ack] = await processIntents(params([{ ...abre, payload: { tableId: 't1', localOrderId: LOCAL } }]))
    expect(ack.status).toBe(status)
    expect(buscarPin).not.toHaveBeenCalled()
    expect(prisma.staffVenue.findFirst).not.toHaveBeenCalled()
  })

  it.each([
    'ADD_ITEMS',
    'PAY_CASH',
    'APPLY_DISCOUNT',
    'APPLY_SERVICE_CHARGE',
    'COMP_ORDER',
    'UPDATE_DETAILS',
    'CANCEL_ORDER',
    'MOVE_ORDER',
    'ASSIGN_ORDER',
    'CLEAR_TABLE',
    'SPLIT_BY_SEAT',
    'KDS_TICKET_MARK',
  ])('%s con esa `autorizacion`: no se busca ningún PIN y se rechaza como hoy', async type => {
    const [ack] = await processIntents(sinPermiso([{ ...abre, type, payload: { ...abre.payload, orderId: 'order-9' } }]))
    expect(ack).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
      message: `No tienes permiso para reproducir ${type}.`,
    })
    expect(buscarPin).not.toHaveBeenCalled()
  })

  it.each([
    ['nada', [], true],
    ['sólo abrir mesas', ['tables:update'], true],
    ['otro permiso', ['orders:comp'], false],
    ['abrir mesas y otro', ['tables:update', 'orders:comp'], false],
  ])('si a la persona le falta %s (%j), el PIN sólo cubre abrir mesas', async (_caso, faltan, vale) => {
    const pin = await pinDeLaCola(prisma as any, { venueId: VENUE, staffId: STAFF, intent: abre as any, faltan, yaOcurrio: false })
    expect(pin).toEqual(vale ? { token: TOKEN, autorizadoPor: 'sv-gerente' } : null)
  })

  it('un intento que encoló otra persona: ACTOR_MISMATCH de hoy, sin mirar el PIN', async () => {
    const [ack] = await processIntents(sinPermiso([{ ...abre, staffId: 'staff-ana' }]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(buscarPin).not.toHaveBeenCalled()
  })

  it('la base no contesta al buscarlo: RETRY con su código, se libera la reserva y se detiene la cola', async () => {
    buscarPin.mockRejectedValueOnce(Object.assign(new Error('pool'), { code: 'P2024' }))
    const acks = await processIntents(
      sinPermiso([abre, { id: 'i-ronda', seq: 10, type: 'ADD_ITEMS', payload: { localOrderId: LOCAL, items: [] } }]),
    )
    expect(acks).toEqual([
      { id: 'i-pin', status: 'RETRY', errorCode: 'P2024', message: 'No se pudo reservar la operación de forma segura. Reintenta.' },
    ])
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalledTimes(1)
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('una reserva CON huella cuya segunda búsqueda falla (al aplicar): RETRY y la huella se queda', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(abierta({ orderId: 'order-A', isNewOrder: true }))
    const gastada = { ...fila, consumedAt: new Date(), consumedRoute: `mesa:abrir:${LOCAL}` }
    buscarPin.mockReset().mockResolvedValueOnce(gastada).mockRejectedValueOnce(new Error('sin base'))
    const [ack] = await processIntents(sinPermiso([abre]))
    expect(ack).toMatchObject({ status: 'RETRY', errorCode: 'INTENT_RESERVATION_FAILED' })
    expect(prisma.posSyncIntent.deleteMany).not.toHaveBeenCalled()
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('una reserva SIN huella con el PIN ya gastado: no se retoma, PERMISSION_DENIED y la fila no se toca', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(abierta())
    buscarPin.mockResolvedValue({ ...fila, consumedAt: new Date(), consumedRoute: `mesa:abrir:${LOCAL}` })
    const [ack] = await processIntents(sinPermiso([abre]))
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalled()
  })
})

describe('PAY_CASH referencia de turno TPV autenticada', () => {
  const shiftId = 'c000000000000000000000010'
  const input = (shift: unknown = shiftId) => [
    { id: 'cash-s3', type: 'PAY_CASH', payload: { orderId: 'order-s3', amountCents: 5000, shiftIdDeLaVenta: shift } },
  ]
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(null)
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    ;(prisma.terminal.findFirst as jest.Mock).mockResolvedValue({ id: 'terminal-own' })
    ;(prisma.shift.findFirst as jest.Mock).mockResolvedValue({ id: shiftId })
    ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'payment-own' })
  })
  it('propaga sólo el turno validado y serial autenticado al mismo payCashOrder', async () => {
    const result = await processIntents({ ...baseParams(input()), terminalSerialNumber: 'AVQD-auth' } as any)
    expect(result[0].status).toBe('ACKED')
    expect(prisma.shift.findFirst).toHaveBeenCalledWith({ where: { id: shiftId, venueId: VENUE }, select: { id: true } })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-s3',
      expect.objectContaining({ shiftIdDeLaVenta: shiftId, terminalSerialNumber: 'AVQD-auth', idempotencyKey: 'cash-s3' }),
    )
  })
  it.each(['local-shift', {}, 123])('TPV nuevo rechaza formato/provisional visible antes del dinero %p', async shift => {
    const result = await processIntents({ ...baseParams(input(shift)), terminalSerialNumber: 'AVQD-auth' } as any)
    expect(result[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })
  it('referencia ajena o inexistente no cobra sobre otro turno', async () => {
    ;(prisma.shift.findFirst as jest.Mock).mockResolvedValue(null)
    const result = await processIntents({ ...baseParams(input()), terminalSerialNumber: 'AVQD-auth' } as any)
    expect(result[0].status).toBe('REJECTED')
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })
  it('sin serial autenticado ignora clave antes ignorada y conserva legacy', async () => {
    const result = await processIntents(baseParams(input({ untrusted: true })))
    expect(result[0].status).toBe('ACKED')
    const args = (orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]
    expect(args.shiftIdDeLaVenta).toBeUndefined()
    expect(prisma.shift.findFirst).not.toHaveBeenCalled()
  })
  it('la terminal que ya movieron a otra sucursal conserva el turno de su venta: lo prueba su sesión (hz:f41aa8e2:D1)', async () => {
    ;(prisma.terminal.findFirst as jest.Mock).mockResolvedValue(null)
    const result = await processIntents({ ...baseParams(input()), terminalSerialNumber: 'AVQD-movida' } as any)
    expect(result[0].status).toBe('ACKED')
    expect((orderMobileService.payCashOrder as jest.Mock).mock.calls[0][2]).toMatchObject({ shiftIdDeLaVenta: shiftId })
  })
})

/**
 * hz:381780f0:D1 (Codex r4 #2 de D25): un interbloqueo que agotó `withDeadlockRetry` sale envuelto — `P2010` con el 40P01 en
 * `meta.code` (consulta cruda: `pg_advisory_xact_lock`, `FOR UPDATE`) o, en una consulta de modelo, sin código exterior. El
 * reducer lo mandaba a cuarentena (REJECTED) aunque es pasajero; ahora lo trata como un `P2034`: RETRY, sin compensar, sin
 * persistir. Un `P2010` con otro SQLSTATE (un SQL roto) sigue siendo REJECTED.
 */
describe('interbloqueo envuelto que agotó los reintentos (hz:381780f0:D1)', () => {
  const { Prisma: P } = jest.requireActual('@prisma/client')
  const crudo = (sqlState: string) =>
    new P.PrismaClientKnownRequestError(`Raw query failed. Code: \`${sqlState}\`. Message: \`ERROR: deadlock detected\``, {
      code: 'P2010',
      clientVersion: '6.19.3',
      meta: { code: sqlState, message: 'ERROR: deadlock detected' },
    })
  const deModelo = (sqlState: string) =>
    new P.PrismaClientUnknownRequestError(
      '\nInvalid `prisma.order.update()` invocation:\n\n\nError occurred during query execution:\n' +
        `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "deadlock detected", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
      { clientVersion: '6.19.3' },
    )
  const promo = { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }
  const sinRechazoGuardado = () =>
    expect(prisma.posSyncIntent.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED' }) }),
    )

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
    ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 2, status: 'PENDING', tableId: 't1', servedById: STAFF })
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
    ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
    markKitchenTicketMock.mockReset().mockResolvedValue(undefined)
  })

  it('CANCEL_ORDER: P2010 con 40P01 adentro → RETRY, sin guardar rechazo y soltando la reserva', async () => {
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(crudo('40P01'))
    const acks = await processIntents(
      baseParams([{ id: 'i-cancel-40p01', type: 'CANCEL_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]),
    )
    expect(acks[0]).toMatchObject({ id: 'i-cancel-40p01', status: 'RETRY', errorCode: 'P2010' })
    sinRechazoGuardado()
    expect(prisma.posSyncIntent.deleteMany).toHaveBeenCalled()
  })

  it('MERGE_ORDERS: 40P01 de una consulta de modelo (sin código exterior) → RETRY y corta el carril', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValueOnce(deModelo('40P01'))
    const acks = await processIntents(
      baseParams([
        { id: 'i-merge-40p01', seq: 1, type: 'MERGE_ORDERS', payload: { orderId: 'order-12', sourceOrderId: 'order-13' } },
        { id: 'i-despues', seq: 2, type: 'APPLY_DISCOUNT', payload: { orderId: 'order-12', discountId: 'd1' } },
      ]),
    )
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ id: 'i-merge-40p01', status: 'RETRY' })
    sinRechazoGuardado()
    expect(orderMobileService.applyOrderDiscount).not.toHaveBeenCalled()
  })

  it('control — CANCEL_ORDER: P2010 con un SQL roto (42601) sigue siendo REJECTED', async () => {
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValueOnce(crudo('42601'))
    const acks = await processIntents(
      baseParams([{ id: 'i-cancel-42601', type: 'CANCEL_ORDER', payload: { orderId: 'order-12', reason: 'x' } }]),
    )
    expect(acks[0]).toMatchObject({ id: 'i-cancel-42601', status: 'REJECTED', errorCode: 'P2010' })
  })

  // hz:5bda0b30:D3: la ronda CON combos es una sola transacción. Antes (hz:381780f0:D1, Codex r3 #1) la que chocaba envuelta retiraba
  // sus promos y se iba a cuarentena: reintentarla podía duplicar el combo que una transacción anterior ya había guardado y otra caja
  // separaba a otro cheque. Ahora el choque revierte la ronda entera y no queda combo que duplicar: se reintenta como cualquier ronda.
  it.each([
    ['sólo combos, P2010 con 40P01 adentro', [promo], () => crudo('40P01')],
    ['mixta, 40P01 de una consulta de modelo', [promo, { productId: 'p-1', quantity: 1 }], () => deModelo('40P01')],
    ['sin promociones, P2010 con 40P01 adentro', [{ productId: 'p-1', quantity: 1 }], () => crudo('40P01')],
    [
      'mixta, transitorio de la LISTA (P2034)',
      [promo, { productId: 'p-1', quantity: 1 }],
      () => Object.assign(new Error('write conflict'), { code: 'P2034' }),
    ],
  ])('ADD_ITEMS %s → RETRY, sin guardar rechazo', async (_caso, items, error) => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, status: 'PENDING' })
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValueOnce(error())
    const [ack] = await processIntents(baseParams([{ id: 'i-choque', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items } }]))
    expect(ack).toMatchObject({ id: 'i-choque', status: 'RETRY' })
    sinRechazoGuardado()
  })

  it('control — un rechazo de negocio de ADD_ITEMS sigue siendo REJECTED', async () => {
    ;(orderTpvService.addItemsToOrder as jest.Mock).mockRejectedValueOnce(new BadRequestError('Producto inactivo'))
    const [ack] = await processIntents(
      baseParams([
        { id: 'i-normal', type: 'ADD_ITEMS', payload: { orderId: 'order-1', items: [promo, { productId: 'p-1', quantity: 1 }] } },
      ]),
    )
    expect(ack).toMatchObject({ status: 'REJECTED' })
  })

  it('KDS_TICKET_MARK: P2010 con 40P01 adentro → RETRY (antes se reconocía y la marca se perdía)', async () => {
    markKitchenTicketMock.mockRejectedValue(crudo('40P01'))
    const [ack] = await processIntents(
      baseParams([
        {
          id: 'k-40p01',
          type: 'KDS_TICKET_MARK',
          payload: { sourceKey: 'sale:e1:none', action: 'BUMP' },
          createdAtLocal: Date.now() - 5_000,
        },
      ]),
    )
    expect(ack).toMatchObject({ id: 'k-40p01', status: 'RETRY' })
  })
})

describe('Codex b3 r2 #3: el candado del replay nombra el plan que trae la función', () => {
  it('mesas y promociones: «PRO» como hoy y, con planes libres, el plan que la trae', async () => {
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: false })
    const mesa = () => processIntents(baseParams([{ id: 'i-m', type: 'OPEN_TABLE', payload: { tableId: 't1' } }]))
    expect((await mesa())[0]).toMatchObject({
      status: 'REJECTED',
      errorCode: 'FEATURE_LOCKED',
      message: 'El servicio de mesas requiere el plan PRO',
    })
    mockFrase.mockImplementationOnce(async (_c, _v, f) => f.conPlan('Básico'))
    expect((await mesa())[0]).toMatchObject({ message: 'El servicio de mesas requiere el plan Básico' })
    expect(mockFrase).toHaveBeenLastCalledWith('TABLE_SERVICE', expect.any(String), expect.any(Object))
    ;(featureAccess.hasFeatureAccess as jest.Mock).mockImplementation(async (_v: string, code: string) => ({
      hasAccess: code !== 'PROMOTIONS',
    }))
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ version: 3, status: 'PENDING' })
    const promo = () =>
      processIntents(
        baseParams([
          {
            id: 'i-p',
            type: 'ADD_ITEMS',
            payload: {
              orderId: 'order-1',
              items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
            },
          },
        ]),
      )
    expect((await promo())[0]).toMatchObject({ status: 'REJECTED', message: 'Las promociones requieren el plan PRO' })
    mockFrase.mockImplementationOnce(async (_c, _v, f) => f.conPlan('Básico'))
    expect((await promo())[0]).toMatchObject({ message: 'Las promociones requieren el plan Básico' })
    expect(mockFrase).toHaveBeenLastCalledWith('PROMOTIONS', expect.any(String), expect.any(Object))
  })
})
