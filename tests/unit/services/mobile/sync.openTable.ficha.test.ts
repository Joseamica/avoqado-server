/**
 * Cuenta con nombre (fichas de barra): el POS abre siempre por `OPEN_TABLE` con `customerName`, `visitaNueva: true` y
 * `createdAtLocal`. El reducer valida el nombre (recortado, 1–30; otra cosa ⇒ REJECTED INVALID_PAYLOAD), se lo pasa a assignTable
 * (11.º); con la hora, assignTable nunca adopta en una ficha (su prueba). Un intent repetido devuelve el MISMO ack sin abrir otra
 * cuenta. Dobles copiados de `sync.payCash.cajaDeLaVenta.test.ts`.
 */

import { processIntents } from '@/services/mobile/sync.mobile.service'
import prisma from '@/utils/prismaClient'
import * as tableService from '@/services/tpv/table.tpv.service'
import * as featureAccess from '@/middlewares/checkFeatureAccess.middleware'
import * as tableOwnership from '@/middlewares/checkTableOwnership.middleware'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import * as serviceCharges from '@/services/mobile/service-charge.mobile.service'
import { ConflictError } from '@/errors/AppError'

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
    order: { findFirst: jest.fn() },
    table: { findFirst: jest.fn() },
    payment: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn() },
    kdsOrder: { findFirst: jest.fn() },
  },
}))
jest.mock('@/services/tpv/table.tpv.service', () => ({
  assignTable: jest.fn(),
  moveOrderToTable: jest.fn(),
  assignOrderWaiter: jest.fn(),
  clearTable: jest.fn(),
}))
jest.mock('@/services/tpv/order.tpv.service', () => ({ addItemsToOrder: jest.fn() }))
jest.mock('@/services/mobile/order.mobile.service', () => ({ payCashOrder: jest.fn(), mergeOrders: jest.fn() }))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ compWholeOrder: jest.fn() }))
jest.mock('@/services/mobile/service-charge.mobile.service', () => ({
  applyServiceCharge: jest.fn(),
  syncAutomaticServiceCharges: jest.fn(),
}))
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

const VENUE = 'venue-1'
const STAFF = 'staff-juan'
const baseParams = (intents: any[]) => ({
  venueId: VENUE,
  staffId: STAFF,
  deviceId: 'device-a',
  intents,
  authorizeIntent: jest.fn((_intent: any, _permission: string) => true),
})
const abrir = (id: string, payload: Record<string, unknown>, createdAtLocal?: number) =>
  processIntents(
    baseParams([{ id, type: 'OPEN_TABLE', payload: { tableId: 'ficha-1', localOrderId: `L-${id}`, ...payload }, createdAtLocal }]),
  )
const llamada = () => (tableService.assignTable as jest.Mock).mock.calls[0]

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.posSyncIntent.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.posSyncIntent.deleteMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.posSyncIntent.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.posSyncIntent.create as jest.Mock).mockResolvedValue({})
  ;(prisma.posSyncIntent.update as jest.Mock).mockResolvedValue({})
  ;(featureAccess.hasFeatureAccess as jest.Mock).mockResolvedValue({ hasAccess: true })
  ;(tableOwnership.isTableOwnershipEnforced as jest.Mock).mockResolvedValue(false)
  ;(tableService.assignTable as jest.Mock).mockResolvedValue({
    order: { id: 'cuenta-juan', orderNumber: 'A-7', version: 1 },
    isNewOrder: true,
  })
})

describe('OPEN_TABLE — nombre de la cuenta', () => {
  it('con la hora y la visita nueva, el nombre recortado llega como 11.º argumento', async () => {
    const acks = await abrir('i-nombre', { visitaNueva: true, customerName: '  Juan  ' }, Date.now() - 1_000)
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'cuenta-juan', isNewOrder: true } })
    expect(llamada()).toHaveLength(11)
    expect(llamada()[9]).toBe(true)
    expect(llamada()[10]).toBe('Juan')
  })

  it('con la hora y sin visita nueva, el nombre llega igual (el 10.º queda vacío)', async () => {
    await abrir('i-nombre-sin-visita', { customerName: 'Ana' }, Date.now() - 1_000)
    expect(llamada()).toHaveLength(11)
    expect(llamada()[9]).toBeUndefined()
    expect(llamada()[10]).toBe('Ana')
  })

  it.each([
    ['vacío', '   '],
    ['de 31', 'x'.repeat(31)],
    ['que no es texto', 42],
  ])('un nombre %s ⇒ REJECTED INVALID_PAYLOAD, sin abrir nada', async (_caso, customerName) => {
    const acks = await abrir(`i-malo-${typeof customerName}`, { visitaNueva: true, customerName }, Date.now() - 1_000)
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(tableService.assignTable).not.toHaveBeenCalled()
  })

  it('un nombre de 30 sí pasa', async () => {
    await abrir('i-treinta', { customerName: 'y'.repeat(30) }, Date.now() - 1_000)
    expect(llamada()[10]).toBe('y'.repeat(30))
  })

  it('sin nombre, la llamada de hoy (sin 11.º)', async () => {
    await abrir('i-sin-nombre', {}, Date.now() - 1_000)
    expect(llamada()).toHaveLength(8)
  })
})

describe('OPEN_TABLE — sin la hora (petición a mano)', () => {
  it('el nombre llega igual (11.º) y lo demás como hoy', async () => {
    await abrir('i-sin-hora', { customerName: 'Juan' })
    expect(llamada()).toHaveLength(11)
    expect(llamada()[6]).toBeUndefined()
    expect(llamada()[7]).toBeUndefined()
    expect(llamada()[10]).toBe('Juan')
  })

  it('sin nombre, la llamada de hoy (seis argumentos)', async () => {
    await abrir('i-de-hoy', {})
    expect(llamada()).toHaveLength(6)
  })
})

describe('OPEN_TABLE — el mismo intent dos veces (respuesta perdida)', () => {
  it('la segunda vez devuelve el MISMO ack sin abrir otra cuenta', async () => {
    const [primero] = await abrir('i-repetido', { visitaNueva: true, customerName: 'Juan' }, Date.now() - 1_000)
    expect(primero.status).toBe('ACKED')
    // Lo que quedó guardado de la primera vez.
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      status: 'ACKED',
      errorCode: null,
      localRef: 'L-i-repetido',
      resultJson: primero.result,
    })
    const [segundo] = await abrir('i-repetido', { visitaNueva: true, customerName: 'Juan' }, Date.now() - 1_000)
    expect(segundo).toMatchObject({ id: 'i-repetido', status: 'ACKED', result: primero.result })
    expect(tableService.assignTable).toHaveBeenCalledTimes(1)
  })
})

// r5 #2: el POS nuevo abre las cuentas con nombre SIEMPRE por la cola, también con red. La apertura en línea (`/open`) evalúa los
// cargos automáticos («desde N comensales»); la cola, para una cuenta NUEVA en una ficha, hace lo mismo (sin frenar si falla).
describe('OPEN_TABLE en una ficha — cargo automático por comensales', () => {
  const mesa = (isTabSlot: boolean) => (prisma.table.findFirst as jest.Mock).mockResolvedValue({ isTabSlot })

  it('cuenta nueva en una ficha ⇒ evalúa los cargos automáticos de esa cuenta', async () => {
    mesa(true)
    const acks = await abrir('i-cargo', { visitaNueva: true, customerName: 'Juan', covers: 8 }, Date.now() - 1_000)
    expect(acks[0].status).toBe('ACKED')
    expect(serviceCharges.syncAutomaticServiceCharges).toHaveBeenCalledWith(VENUE, 'cuenta-juan')
  })

  it('si evaluar el cargo falla, la apertura queda igual (ACKED)', async () => {
    mesa(true)
    ;(serviceCharges.syncAutomaticServiceCharges as jest.Mock).mockRejectedValue(new Error('boom'))
    const acks = await abrir('i-cargo-falla', { visitaNueva: true, customerName: 'Juan' }, Date.now() - 1_000)
    expect(acks[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'cuenta-juan' } })
  })

  it('mesa normal ⇒ como hoy, sin evaluar (deuda aparte)', async () => {
    mesa(false)
    await abrir('i-mesa-normal', {}, Date.now() - 1_000)
    expect(serviceCharges.syncAutomaticServiceCharges).not.toHaveBeenCalled()
  })

  it('cuenta que ya existía (adoptada) ⇒ sin evaluar', async () => {
    mesa(true)
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({ order: { id: 'cuenta-juan', version: 3 }, isNewOrder: false })
    await abrir('i-adoptada', { customerName: 'Juan' })
    expect(serviceCharges.syncAutomaticServiceCharges).not.toHaveBeenCalled()
  })
})

// r5 #1: Unir por la cola. El POS nuevo manda `porCuenta: true`; la cola lo pasa a la fusión. El rechazo por POS viejo es definitivo
// (REJECTED, nunca RETRY: actualizar el POS no lo arregla un reintento).
describe('MERGE_ORDERS — porCuenta', () => {
  const unir = (id: string, payload: Record<string, unknown>) =>
    processIntents(baseParams([{ id, type: 'MERGE_ORDERS', payload: { orderId: 'o-destino', sourceOrderId: 'o-origen', ...payload } }]))

  it('sin la marca ⇒ la fusión recibe porCuenta: false', async () => {
    await unir('m-sin', {})
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'o-origen', STAFF, { porCuenta: false })
  })

  it('con porCuenta: true ⇒ la fusión lo recibe', async () => {
    await unir('m-con', { porCuenta: true })
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'o-origen', STAFF, { porCuenta: true })
  })

  it('el 409 de POS viejo ⇒ REJECTED con su código', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValue(
      new ConflictError('Actualiza el POS para unir cuentas de barra separadas', 'TAB_SLOT_MERGE_NEEDS_UPDATE'),
    )
    const acks = await unir('m-viejo', {})
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TAB_SLOT_MERGE_NEEDS_UPDATE' })
  })
})
