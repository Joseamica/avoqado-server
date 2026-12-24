/**
 * Replay de la cola sin red (POST /mobile|tpv/venues/:venueId/sync/intents) cuando cambió QUIÉN opera o QUÉ
 * puede hacer entre el momento en que se encoló la venta y el momento en que vuelve la red.
 *
 * Recorre el camino REAL controller → getUserAccess (simulado: es la base) → hasPermission real → processIntents real.
 * Sólo se simulan la base y los servicios de efecto (el cobro). Cubre lo que el laboratorio de 40 negocios no cubría
 * (sus fixtures apagan PIN y turnos):
 *   1. permiso revocado al cajero que encoló;
 *   2. cajero desactivado mientras el aparato estaba sin red;
 *   3. otra persona inició sesión en el aparato antes de que volviera la red (con y sin `staffId` en el intent).
 *
 * Cierre Mesas40 §9 «PIN/aparato», 14-oct-2026.
 */
import type { Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import { syncIntents } from '@/controllers/mobile/sync.mobile.controller'
import { getUserAccess } from '@/services/access/access.service'
import prisma from '@/utils/prismaClient'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'
import { logAction } from '@/services/dashboard/activity-log.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { firmarAutorTpv, generateAccessToken, generateRefreshToken, verifyToken } from '@/security'
import { esTokenDeLaApi } from '@/utils/tokenDeLaApi'
import jwt from 'jsonwebtoken'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(),
    posSyncIntent: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    order: { findFirst: jest.fn(), findUnique: jest.fn() },
    payment: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn() },
    kdsOrder: { findFirst: jest.fn() },
    staff: { findUnique: jest.fn() },
  },
}))
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))
jest.mock('@/services/mobile/sync-recovery.mobile.service', () => ({ lookupSyncRecovery: jest.fn() }))
jest.mock('@/services/tpv/table.tpv.service', () => ({
  assignTable: jest.fn(),
  moveOrderToTable: jest.fn(),
  assignOrderWaiter: jest.fn(),
  clearTable: jest.fn(),
}))
jest.mock('@/services/tpv/order.tpv.service', () => ({ addItemsToOrder: jest.fn() }))
jest.mock('@/services/mobile/order.mobile.service', () => ({
  payCashOrder: jest.fn(),
  applyOrderDiscount: jest.fn(),
  updateOrderDetails: jest.fn(),
  cancelOrder: jest.fn(),
  splitOrderItems: jest.fn(),
  splitOrderBySeat: jest.fn(),
  mergeOrders: jest.fn(),
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ compWholeOrder: jest.fn() }))
jest.mock('@/services/mobile/service-charge.mobile.service', () => ({ applyServiceCharge: jest.fn() }))
jest.mock('@/services/promotions/promotion.service', () => ({ applyPromotionToOrder: jest.fn(), removeIntentPromotions: jest.fn() }))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({ hasFeatureAccess: jest.fn() }))
jest.mock('@/middlewares/checkTableOwnership.middleware', () => ({
  isTableOwnershipEnforced: jest.fn(),
  staffCanManageAllTables: jest.fn(),
  DEFAULT_OWNERSHIP_OVERRIDES: ['tables:manage-all'],
  PAYMENT_OWNERSHIP_OVERRIDES: ['tables:manage-all', 'tables:pay-any'],
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({ markKitchenTicket: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

const VENUE = 'venue-mesas40'
const CAJERA_A = 'staff-ana' // encoló la venta sin red
const CAJERO_B = 'staff-beto' // inició sesión después en el mismo aparato
const DEVICE = 'device-caja-1'

const accesoCon = (userId: string, corePermissions: string[]) => ({
  userId,
  venueId: VENUE,
  organizationId: 'org-1',
  role: StaffRole.CASHIER,
  corePermissions,
  whiteLabelEnabled: false,
  enabledFeatures: [],
  featureAccess: {},
  featureMetadata: {},
})

/** Venta en efectivo cobrada SIN red por la cajera A (Android manda `staffId`; TPV/iOS hoy no). */
const cobroEnEfectivo = (id: string, conActor: boolean) => ({
  id,
  seq: 7,
  type: 'PAY_CASH',
  ...(conActor ? { staffId: CAJERA_A } : {}),
  payload: { orderId: 'order-mesa-4', amountCents: 25000 },
})

function replay(autenticado: string, intents: unknown[], terminalSerialNumber?: string) {
  const req = {
    params: { venueId: VENUE },
    body: { deviceId: DEVICE, intents },
    authContext: { userId: autenticado, venueId: VENUE, ...(terminalSerialNumber ? { terminalSerialNumber } : {}) },
  } as unknown as Request
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
  return syncIntents(req, res as unknown as Response).then(() => ({
    status: res.status.mock.calls[0]?.[0] as number,
    body: res.json.mock.calls[0]?.[0] as { success: boolean; data?: any[] },
  }))
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
  ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.payment.findUnique as jest.Mock).mockResolvedValue(null)
  ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
  ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
  ;(tableOwnership.staffCanManageAllTables as jest.Mock).mockResolvedValue(false)
  ;(orderMobileService.payCashOrder as jest.Mock).mockResolvedValue({ paymentId: 'pay-1', orderNumber: 'A-1', digitalReceipt: null })
})

describe('replay de la cola: permisos VIGENTES de quien está autenticado', () => {
  it('control: misma cajera con su permiso vigente → ACKED y el cobro se atribuye a ella', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERA_A, ['payments:create']))

    const { status, body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-ok', true)])

    expect(status).toBe(200)
    expect(getUserAccess).toHaveBeenCalledWith(CAJERA_A, VENUE)
    expect(body.data?.[0]).toMatchObject({ id: 'cash-ok', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-mesa-4',
      expect.objectContaining({ staffId: CAJERA_A, idempotencyKey: 'cash-ok', isOfflineReplay: true }),
    )
  })

  it('permiso revocado mientras estaba sin red → REJECTED PERMISSION_DENIED, sin cobro, y el rechazo queda guardado', async () => {
    // El gerente le quitó `payments:create` a la cajera ANTES de que volviera la red.
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERA_A, ['orders:create']))

    const { status, body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-revocado', true)])

    expect(status).toBe(200)
    expect(body.data?.[0]).toMatchObject({ id: 'cash-revocado', status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' }) }),
    )
  })

  it('LÍMITE: devolverle el permiso después NO revive la venta — la llave quedó REJECTED para siempre', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERA_A, ['payments:create']))
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      type: 'PAY_CASH',
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
      resultJson: null,
      createdAt: new Date(Date.now() - 60_000),
    })

    const { body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-revocado', true)])

    expect(body.data?.[0]).toMatchObject({ id: 'cash-revocado', status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })
})

describe('replay de la cola: «Todos los permisos» con marca blanca (hz:1d10e3f9:D5)', () => {
  it('la marca blanca le recortó *:* (panel, MCP, asistente) pero la cola lo reproduce como en línea → ACKED', async () => {
    // `getUserAccess` abre *:* sin lo que la sucursal le apaga al puesto y lo avisa en `apagadosPorMarcaBlanca`.
    ;(getUserAccess as jest.Mock).mockResolvedValue({ ...accesoCon(CAJERA_A, ['menu:read']), apagadosPorMarcaBlanca: ['orders:read'] })

    const { body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-todos', true)])

    expect(body.data?.[0]).toMatchObject({ id: 'cash-todos', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalled()
  })
})

describe('replay de la cola: cajero desactivado mientras el aparato estaba sin red', () => {
  // getUserAccess lanza un Error plano (access.service.ts: «User … has no access to venue …») cuando la persona o su
  // fila de sucursal están inactivas. El controller lo atrapa como error de INFRAESTRUCTURA.
  const desactivado = () => (getUserAccess as jest.Mock).mockRejectedValue(new Error(`User ${CAJERA_A} has no access to venue ${VENUE}`))

  // Arreglado el 14-oct (antes: 500 ⇒ Android lo trata como red caída y reintenta el lote ENTERO para siempre, con los
  // cobros de los demás cajeros atorados detrás). Ahora es un rechazo de negocio por intent: queda visible para el gerente.
  it('cajero desactivado → cada intent REJECTED PERMISSION_DENIED (cuarentena visible), sin cobro, y el rechazo queda guardado', async () => {
    desactivado()

    const { status, body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-desactivada', true)])

    expect(status).toBe(200)
    expect(body.data?.[0]).toMatchObject({ id: 'cash-desactivada', status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' }) }),
    )
  })

  it('un error de INFRAESTRUCTURA al leer permisos sigue siendo 500 (transitorio: el aparato reintenta)', async () => {
    ;(getUserAccess as jest.Mock).mockRejectedValue(new Error("Can't reach database server"))

    const { status } = await replay(CAJERA_A, [cobroEnEfectivo('cash-infra', true)])

    expect(status).toBe(500)
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })
})

describe('replay de la cola: otra persona inició sesión en el aparato antes de que volviera la red', () => {
  it('intent CON staffId (Android/Windows) → REJECTED ACTOR_MISMATCH: no se cobra a nombre de quien no cobró', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERO_B, ['payments:create']))

    const { status, body } = await replay(CAJERO_B, [cobroEnEfectivo('cash-relevo', true)])

    expect(status).toBe(200)
    expect(body.data?.[0]).toMatchObject({ id: 'cash-relevo', status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(prisma.posSyncIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' }) }),
    )
  })

  it('LÍMITE: si después vuelve la cajera original con la MISMA llave, recibe el mismo REJECTED (no se cobra dos veces ni se recupera solo)', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERA_A, ['payments:create']))
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      type: 'PAY_CASH',
      status: 'REJECTED',
      errorCode: 'ACTOR_MISMATCH',
      staffId: CAJERO_B,
      resultJson: null,
      createdAt: new Date(Date.now() - 60_000),
    })

    const { body } = await replay(CAJERA_A, [cobroEnEfectivo('cash-relevo', true)])

    expect(body.data?.[0]).toMatchObject({ id: 'cash-relevo', status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
  })

  // HALLAZGO (reportado): la TPV (SyncIntentDto.kt) no manda `staffId` en ningún intent e iOS sólo lo manda en
  // KDS_ITEM_PROGRESS. El servidor sólo compara actor cuando el intent lo trae (sync.mobile.service.ts:632), así que
  // sin él no puede notar el relevo: el cobro se registra a nombre de quien esté autenticado al volver la red.
  it('HALLAZGO: intent SIN staffId (TPV hoy, iOS hoy) → se aplica y se ATRIBUYE a quien inició sesión después', async () => {
    ;(getUserAccess as jest.Mock).mockResolvedValue(accesoCon(CAJERO_B, ['payments:create']))

    const { body } = await replay(CAJERO_B, [cobroEnEfectivo('cash-sin-actor', false)])

    expect(body.data?.[0]).toMatchObject({ id: 'cash-sin-actor', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-mesa-4',
      expect.objectContaining({ staffId: CAJERO_B, idempotencyKey: 'cash-sin-actor' }),
    )
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ staffId: CAJERO_B }) }),
    )
  })
})

// hz:14c40593:D7: la terminal sube su cola con la sesión de quien está ADENTRO. Cada operación trae la firma que el SERVIDOR le dio a quien
// la hizo al entrar con su PIN: el permiso y el autor son de esa persona.
describe('replay de la cola de la TERMINAL: lo hecho sin red es de quien lo hizo (firma de autor)', () => {
  const SERIAL = 'AVQD-PRUEBA-1'
  const COCINA = 'staff-cocina'
  const firmaDe = (staffId: string, cambios: { venueId?: string; terminalSerialNumber?: string } = {}) =>
    firmarAutorTpv({ staffId, venueId: VENUE, terminalSerialNumber: SERIAL, ...cambios })
  const conFirma = (id: string, firmaDeAutor: unknown, resto: Record<string, unknown> = {}) => ({
    ...cobroEnEfectivo(id, false),
    ...(firmaDeAutor === undefined ? {} : { firmaDeAutor }),
    ...resto,
  })
  const permisos: Record<string, string[]> = {
    [CAJERA_A]: ['payments:create', 'orders:create', 'tables:update'],
    [CAJERO_B]: ['payments:create', 'orders:comp', 'orders:create'],
    [COCINA]: ['orders:update'],
  }

  beforeEach(() => {
    ;(getUserAccess as jest.Mock).mockImplementation(async (quien: string) => {
      if (!permisos[quien]) throw new Error(`User ${quien} has no access to venue ${VENUE}`)
      return accesoCon(quien, permisos[quien])
    })
    ;(prisma.staff.findUnique as jest.Mock).mockResolvedValue({ firstName: 'Ana', lastName: 'Ruiz' })
  })
  /** La misma lectura de `staff` contesta el nombre (nota) y el corte de sus sesiones (`concesionCortada`). */
  const corteDeAna = (corte: { lastPasswordReset?: Date; sessionsRevokedAt?: Date }) =>
    (prisma.staff.findUnique as jest.Mock).mockResolvedValue({ firstName: 'Ana', lastName: 'Ruiz', ...corte })
  /** La nota se escribe sin hacer esperar la respuesta. */
  const notas = async () => {
    await new Promise(setImmediate)
    return (logAction as jest.Mock).mock.calls.map(([nota]) => nota)
  }

  it('cobró Ana, sube COCINA (que no puede cobrar) → se registra ya, a nombre de Ana, y la bitácora dice quién lo entregó', async () => {
    const { body } = await replay(COCINA, [conFirma('d7-cobro', firmaDe(CAJERA_A))], SERIAL)

    expect(body.data?.[0]).toMatchObject({ id: 'd7-cobro', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(
      VENUE,
      'order-mesa-4',
      expect.objectContaining({ staffId: CAJERA_A, idempotencyKey: 'd7-cobro' }),
    )
    expect(prisma.posSyncIntent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ staffId: CAJERA_A }) }),
    )
    expect(await notas()).toEqual([
      expect.objectContaining({
        action: 'POS_SYNC_DELIVERED_BY_OTHER',
        staffId: COCINA,
        entityId: 'd7-cobro',
        data: expect.objectContaining({ hizo: 'Ana Ruiz', hizoId: CAJERA_A, quedoASuNombre: true, intentType: 'PAY_CASH' }),
      }),
    ])
  })

  it('se perdió la respuesta y la terminal lo vuelve a subir → contesta lo mismo, sin otro cobro ni otra nota', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      idempotencyKey: 'd7-otra-vez',
      type: 'PAY_CASH',
      status: 'ACKED',
      staffId: CAJERA_A,
      createdAt: new Date(),
      resultJson: { orderId: 'order-mesa-4', paymentId: 'pay-1' },
    })
    const { body } = await replay(COCINA, [conFirma('d7-otra-vez', firmaDe(CAJERA_A))], SERIAL)
    expect(body.data?.[0]).toMatchObject({ id: 'd7-otra-vez', status: 'ACKED' })
    expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    expect(await notas()).toEqual([])
  })

  it('sube otra persona que SÍ puede cobrar → también queda a nombre de Ana', async () => {
    await replay(CAJERO_B, [conFirma('d7-b', firmaDe(CAJERA_A))], SERIAL)
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(VENUE, 'order-mesa-4', expect.objectContaining({ staffId: CAJERA_A }))
  })

  it('una sola persona: igual que siempre y sin nota en la bitácora', async () => {
    const { body } = await replay(CAJERA_A, [conFirma('d7-misma', firmaDe(CAJERA_A))], SERIAL)
    expect(body.data?.[0]).toMatchObject({ status: 'ACKED' })
    expect(await notas()).toEqual([])
    expect(getUserAccess).toHaveBeenCalledTimes(1)
  })

  it('cada operación del lote con SU autor: lo que COCINA hizo sin permiso se rechaza y no estorba a lo de Ana', async () => {
    const { body } = await replay(
      COCINA,
      [conFirma('d7-lote-1', firmaDe(COCINA), { seq: 7 }), conFirma('d7-lote-2', firmaDe(CAJERA_A), { seq: 8 })],
      SERIAL,
    )
    expect(body.data?.map((a: any) => [a.id, a.status, a.errorCode])).toEqual([
      ['d7-lote-1', 'REJECTED', 'PERMISSION_DENIED'],
      ['d7-lote-2', 'ACKED', undefined],
    ])
    expect(orderMobileService.payCashOrder).toHaveBeenCalledTimes(1)
  })

  it('la cortesía de quien no puede darla NO sale con el permiso de quien entró después', async () => {
    const cortesia = { type: 'COMP_ORDER', payload: { orderId: 'order-mesa-4', reason: 'Demora' } }
    const { body } = await replay(CAJERO_B, [conFirma('d7-cortesia', firmaDe(CAJERA_A), cortesia)], SERIAL)
    expect(body.data?.[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(compWholeOrder).not.toHaveBeenCalled()
  })

  it('la mesa abierta sin red la abre su mesera, aunque suba COCINA', async () => {
    ;(assignTable as jest.Mock).mockResolvedValue({ order: { id: 'order-nueva', orderNumber: 'A-2', version: 1 }, isNewOrder: true })
    await replay(
      COCINA,
      [conFirma('d7-abrir', firmaDe(CAJERA_A), { type: 'OPEN_TABLE', payload: { tableId: 'mesa-4', covers: 2, localOrderId: 'local-1' } })],
      SERIAL,
    )
    expect(assignTable).toHaveBeenCalled()
    expect(JSON.stringify((assignTable as jest.Mock).mock.calls[0])).toContain(CAJERA_A)
    expect(JSON.stringify((assignTable as jest.Mock).mock.calls[0])).not.toContain(COCINA)
  })

  it('a Ana ya le quitaron «Cobrar» → se rechaza aunque quien sube sí pueda: el permiso no se presta', async () => {
    ;(getUserAccess as jest.Mock).mockImplementation(async (quien: string) =>
      accesoCon(quien, quien === CAJERA_A ? ['orders:create'] : ['payments:create']),
    )
    const { body } = await replay(CAJERO_B, [conFirma('d7-revocado', firmaDe(CAJERA_A))], SERIAL)
    expect(body.data?.[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
  })

  it('a Ana la dieron de baja → queda a nombre de quien lo sube, con nota (regla del 2 y 3-dic)', async () => {
    const { body } = await replay(CAJERO_B, [conFirma('d7-baja', firmaDe('staff-ya-no-esta'))], SERIAL)
    expect(body.data?.[0]).toMatchObject({ status: 'ACKED' })
    expect(orderMobileService.payCashOrder).toHaveBeenCalledWith(VENUE, 'order-mesa-4', expect.objectContaining({ staffId: CAJERO_B }))
    expect(await notas()).toEqual([
      expect.objectContaining({
        action: 'POS_SYNC_DELIVERED_BY_OTHER',
        staffId: CAJERO_B,
        data: expect.objectContaining({ hizoId: 'staff-ya-no-esta', quedoASuNombre: false }),
      }),
    ])
  })

  it('un error de la base al leer los permisos de Ana es transitorio (500): no se rechaza el cobro', async () => {
    ;(getUserAccess as jest.Mock).mockImplementation(async (quien: string) => {
      if (quien === CAJERA_A) throw new Error("Can't reach database server")
      return accesoCon(quien, permisos[quien])
    })
    const { status } = await replay(COCINA, [conFirma('d7-infra', firmaDe(CAJERA_A))], SERIAL)
    expect(status).toBe(500)
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('la firma que Ana recibió DESPUÉS del corte sí vale', async () => {
    corteDeAna({ sessionsRevokedAt: new Date(Date.now() - 5000) })
    const { body } = await replay(COCINA, [conFirma('d7-tras-corte', firmaDe(CAJERA_A))], SERIAL)
    expect(body.data?.[0]).toMatchObject({ status: 'ACKED' })
  })

  it('un error de la base al leer ese corte también es transitorio (500), no un rechazo', async () => {
    ;(prisma.staff.findUnique as jest.Mock).mockRejectedValue(new Error("Can't reach database server"))
    const { status } = await replay(COCINA, [conFirma('d7-corte-infra', firmaDe(CAJERA_A))], SERIAL)
    expect(status).toBe(500)
    expect(prisma.posSyncIntent.create).not.toHaveBeenCalled()
  })

  it('un lote de una sola persona lee su corte una vez, no una por operación', async () => {
    const firma = firmaDe(CAJERA_A)
    await replay(
      COCINA,
      [1, 2, 3].map(n => conFirma(`d7-lote-corte-${n}`, firma, { seq: n })),
      SERIAL,
    )
    const lecturasDelCorte = (prisma.staff.findUnique as jest.Mock).mock.calls.filter(([q]) => q.select?.sessionsRevokedAt)
    expect(lecturasDelCorte).toHaveLength(1)
  })

  describe('una firma que no vale se ignora: todo queda como antes, con quien está adentro', () => {
    const secreto = process.env.ACCESS_TOKEN_SECRET as string
    const token = {
      userId: CAJERA_A,
      staffId: CAJERA_A,
      venueId: VENUE,
      orgId: 'org-1',
      role: StaffRole.CASHIER,
      terminalSerialNumber: SERIAL,
    }
    it.each([
      ['no viene (app anterior)', () => undefined],
      ['no es texto', () => ({ staffId: CAJERA_A })],
      ['es sólo el id de la persona', () => CAJERA_A],
      ['viene alterada', () => firmaDe(CAJERA_A).slice(0, -3) + 'abc'],
      ['la dio OTRA terminal', () => firmaDe(CAJERA_A, { terminalSerialNumber: 'AVQD-OTRA' })],
      ['es de OTRO negocio', () => firmaDe(CAJERA_A, { venueId: 'venue-otro' })],
      ['es un token de sesión de Ana', () => generateAccessToken(token)],
      ['es un token de renovación de Ana', () => generateRefreshToken(token)],
      [
        'la firmó otra llave',
        () =>
          jwt.sign({ sub: CAJERA_A, venueId: VENUE, terminalSerialNumber: SERIAL, type: 'autor-tpv' }, 'otra', {
            issuer: 'avoqado-api',
            audience: 'avoqado-autor-tpv',
          }),
      ],
      [
        'no lleva firma (alg none)',
        () =>
          jwt.sign({ sub: CAJERA_A, venueId: VENUE, terminalSerialNumber: SERIAL, type: 'autor-tpv' }, '', {
            algorithm: 'none',
            issuer: 'avoqado-api',
            audience: 'avoqado-autor-tpv',
          }),
      ],
    ])('%s', async (_caso, firma) => {
      expect(secreto).toBeTruthy()
      const { status, body } = await replay(COCINA, [conFirma('d7-mala', firma())], SERIAL)
      expect(status).toBe(200)
      expect(body.data?.[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
      expect(orderMobileService.payCashOrder).not.toHaveBeenCalled()
    })

    it.each([
      ['Ana cerró sus sesiones en todos sus dispositivos', { sessionsRevokedAt: new Date(Date.now() + 1000) }],
      ['Ana cambió su contraseña', { lastPasswordReset: new Date(Date.now() + 1000) }],
    ])('es anterior a que %s', async (_caso, corte) => {
      const firma = firmaDe(CAJERA_A)
      corteDeAna(corte)
      const { status, body } = await replay(COCINA, [conFirma('d7-cortada', firma)], SERIAL)
      expect(status).toBe(200)
      expect(body.data?.[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    })

    it('tiene más de 60 días', async () => {
      const firma = firmaDe(CAJERA_A)
      const enDias = (dias: number) => jest.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + dias * 86_400_000)
      try {
        enDias(59)
        expect((await replay(COCINA, [conFirma('d7-59-dias', firma)], SERIAL)).body.data?.[0]).toMatchObject({ status: 'ACKED' })
        jest.restoreAllMocks()
        enDias(61)
        expect((await replay(COCINA, [conFirma('d7-61-dias', firma)], SERIAL)).body.data?.[0]).toMatchObject({
          status: 'REJECTED',
          errorCode: 'PERMISSION_DENIED',
        })
      } finally {
        jest.restoreAllMocks()
      }
    })

    it('una sesión que no es de terminal (POS, panel) no puede usarla', async () => {
      const { body } = await replay(COCINA, [conFirma('d7-pos', firmaDe(CAJERA_A))])
      expect(body.data?.[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    })
  })

  it('la firma no sirve para entrar: la API y la renovación la rechazan', () => {
    const firma = firmaDe(CAJERA_A)
    expect(esTokenDeLaApi(jwt.decode(firma))).toBe(false)
    expect(verifyToken(firma)).toBeNull()
  })
})
