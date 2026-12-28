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
    order: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(async (a: any) => a.where.id.in.map((id: string) => ({ id }))),
    },
    table: { findFirst: jest.fn() },
    payment: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn() },
    separacionDeCuenta: { findUnique: jest.fn(async () => null) }, // ningún id de aquí es la llave de una separación
    kdsOrder: { findFirst: jest.fn() },
    permissionOverride: { findFirst: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
  },
}))
jest.mock('@/services/tpv/table.tpv.service', () => ({
  assignTable: jest.fn(),
  moveOrderToTable: jest.fn(),
  assignOrderWaiter: jest.fn(),
  clearTable: jest.fn(),
}))
jest.mock('@/services/tpv/order.tpv.service', () => ({ addItemsToOrder: jest.fn() }))
jest.mock('@/services/mobile/order.mobile.service', () => ({ payCashOrder: jest.fn(), mergeOrders: jest.fn(), cancelOrder: jest.fn() }))
jest.mock('@/services/mobile/unirCuentas.mobile.service', () => jest.requireActual('../../../__helpers__/unionSinRecibo'))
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

describe('OPEN_TABLE — el PIN del gerente se gasta en la transacción que abre la cuenta (hz:1c2e2347:D7)', () => {
  const LOCAL = '7F0F9C1E-52A5-4D0A-9A51-0D6A3F1B2C3D'
  const LLAVE = `mesa:abrir:${LOCAL.toLowerCase()}`
  const TOKEN = 'b1c7a1de-0f43-4c1e-8f55-1f6f2a7e9d10'
  const pasos: string[] = []
  const tx = (gastados = 1) => ({
    order: { update: jest.fn(async () => pasos.push('hora')) },
    posSyncIntent: { updateMany: jest.fn(async () => (pasos.push('huella'), { count: 1 })) },
    permissionOverride: { updateMany: jest.fn(async () => (pasos.push('pin'), { count: gastados })) },
    activityLog: { create: jest.fn(async () => pasos.push('bitacora')) },
  })
  const admitida = { orderId: 'cuenta-juan', isNewOrder: true }
  const gancho = () => llamada()[5]
  beforeEach(() => {
    pasos.length = 0
    ;(prisma.permissionOverride.findFirst as jest.Mock).mockResolvedValue({
      operationKey: LLAVE,
      permission: 'tables:update',
      requestedById: 'sv-juan',
      authorizedById: 'sv-gerente',
      expiresAt: new Date(0),
      consumedAt: null,
      consumedRoute: null,
    })
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv-juan' })
  })

  it.each([
    ['con la hora', Date.now() - 1_000, ['hora', 'huella', 'pin', 'bitacora']],
    ['sin la hora', undefined, ['huella', 'pin', 'bitacora']],
  ])('%s: primero la huella, después el gasto y su bitácora, con la transacción de la mesa', async (_caso, hora, esperado) => {
    await abrir('i-pin', { localOrderId: LOCAL, autorizacion: TOKEN }, hora)
    const t = tx()
    await gancho()(t, admitida)
    expect(pasos).toEqual(esperado)
    expect(t.permissionOverride.updateMany).toHaveBeenCalledWith({
      where: { token: TOKEN, venueId: VENUE, operationKey: LLAVE, consumedAt: null },
      data: { consumedAt: expect.any(Date), consumedRoute: LLAVE },
    })
    expect(t.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'PERMISSION_OVERRIDE_USED',
        entity: 'Order',
        entityId: 'cuenta-juan',
        staffId: STAFF,
        venueId: VENUE,
        data: {
          permission: 'tables:update',
          operationKey: LLAVE,
          authorizedByStaffVenueId: 'sv-gerente',
          localOrderId: LOCAL,
          intentId: 'i-pin',
        },
      }),
    })
  })

  it('también cuando la mesa ya tenía cuenta y se adopta', async () => {
    await abrir('i-pin-adopta', { localOrderId: LOCAL, autorizacion: TOKEN })
    const t = tx()
    await gancho()(t, { ...admitida, isNewOrder: false })
    expect(pasos).toEqual(['huella', 'pin', 'bitacora'])
  })

  it('si otro intento ya lo gastó, lanza el PERMISSION_DENIED de hoy y no escribe la bitácora', async () => {
    await abrir('i-pin-tarde', { localOrderId: LOCAL, autorizacion: TOKEN })
    await expect(gancho()(tx(0), admitida)).rejects.toMatchObject({
      errorCode: 'PERMISSION_DENIED',
      message: 'No tienes permiso para reproducir OPEN_TABLE.',
    })
    expect(pasos).toEqual(['huella', 'pin'])
  })

  it.each([
    ['sin la hora', undefined, ['huella']],
    ['con la hora, que es lo que manda el POS', Date.now() - 1_000, ['hora', 'huella']],
  ])('sin PIN, el gancho de hoy: sin gasto ni bitácora (%s)', async (_caso, hora, esperado) => {
    await abrir('i-sin-pin', { localOrderId: LOCAL }, hora)
    await gancho()(tx(), admitida)
    expect(pasos).toEqual(esperado)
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

// r5 #2 deshecho (ruling tras Codex r6): reproducir la apertura NO agrega el cargo automático. Al reproducir la cola, un cargo que el
// cliente nunca vio convertía un pago completo en efectivo sin red en abono (R1) y caía también en aperturas sin nombre de POS viejos
// (R2). La cuenta de barra queda como una mesa abierta sin red hoy (deuda anotada).
describe('OPEN_TABLE en una ficha — sin cargo automático al reproducir', () => {
  it('cuenta nueva en una ficha por la cola ⇒ NO evalúa los cargos automáticos', async () => {
    ;(prisma.table.findFirst as jest.Mock).mockResolvedValue({ isTabSlot: true })
    const acks = await abrir('i-sin-cargo', { visitaNueva: true, customerName: 'Juan', covers: 8 }, Date.now() - 1_000)
    expect(acks[0].status).toBe('ACKED')
    expect(serviceCharges.syncAutomaticServiceCharges).not.toHaveBeenCalled()
  })
})

// hz:9a3fa1e1:D4: la terminal abre la barra por la cola también CON red (si se pierde la respuesta, la misma llave no abre otra). Con `edadMs`
// dice cuánto llevaba guardada al salir: si acaba de abrirse nadie la ha cobrado, y lleva su cargo por grupo como una mesa abierta con red.
describe('OPEN_TABLE con edadMs — cuenta que acaba de abrirse', () => {
  const sincroniza = serviceCharges.syncAutomaticServiceCharges as jest.Mock
  const abrirCon = (id: string, edadMs: unknown, puede: (permiso: string) => boolean = () => true) =>
    processIntents({
      ...baseParams([{ id, type: 'OPEN_TABLE', payload: { tableId: 'ficha-1', localOrderId: `L-${id}`, covers: 12 }, edadMs }]),
      authorizeIntent: (_intent: any, permiso: string) => puede(permiso),
    })
  beforeEach(() => {
    sincroniza.mockReset().mockResolvedValue({ total: 0 })
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValue({ version: 2 })
  })

  it('lleva su cargo aunque la abra la hostess, que sólo trae el permiso de mesas, y el ack dice la versión de después', async () => {
    const [ack] = await abrirCon('c-hostess', 350, permiso => permiso === 'tables:update')
    expect(sincroniza).toHaveBeenCalledWith(VENUE, 'cuenta-juan')
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: 'cuenta-juan', version: 2 } })
  })

  it.each([
    ['que subió tarde', 15_000],
    ['con el reloj movido', -1],
    ['de una app que no lo manda', undefined],
    ['que no es número', '350'],
  ])('una apertura %s ⇒ sin cargo, como hoy', async (caso, edadMs) => {
    const [ack] = await abrirCon(`c-${caso}`, edadMs)
    expect(ack).toMatchObject({ status: 'ACKED', result: { version: 1 } })
    expect(sincroniza).not.toHaveBeenCalled()
  })

  it('abierta y cobrada sin red en segundos: el cobro viene en el mismo envío ⇒ sin cargo; el cobro de OTRA cuenta no se lo quita', async () => {
    const abre = (id: string) => ({
      id,
      seq: 1,
      type: 'OPEN_TABLE',
      payload: { tableId: 'ficha-1', localOrderId: `L-${id}`, covers: 12 },
      edadMs: 5_000,
    })
    const cobra = (localOrderId: string) => ({
      id: `p-${localOrderId}`,
      seq: 2,
      type: 'PAY_CASH',
      payload: { localOrderId, amountCents: 24000 },
    })
    await processIntents(baseParams([abre('c-cobrada'), cobra('L-c-cobrada')]) as any)
    expect(sincroniza).not.toHaveBeenCalled()
    await processIntents(baseParams([abre('c-abierta'), cobra('L-de-otra')]) as any)
    expect(sincroniza).toHaveBeenCalledTimes(1)
  })

  it('si la cuenta ya existía (la abrió otro aparato) no se toca', async () => {
    ;(tableService.assignTable as jest.Mock).mockResolvedValue({
      order: { id: 'de-otro', orderNumber: 'A-8', version: 5 },
      isNewOrder: false,
    })
    const [ack] = await abrirCon('c-de-otro', 350)
    expect(ack).toMatchObject({ status: 'ACKED', result: { version: 5 } })
    expect(sincroniza).not.toHaveBeenCalled()
  })

  it('sin ninguna regla que aplique, la versión es la de hoy; y si el cargo truena, la cuenta queda abierta', async () => {
    sincroniza.mockResolvedValueOnce(null)
    expect((await abrirCon('c-sin-regla', 350))[0]).toMatchObject({ status: 'ACKED', result: { version: 1 } })
    sincroniza.mockRejectedValueOnce(new Error('base ocupada'))
    expect((await abrirCon('c-truena', 350))[0]).toMatchObject({ status: 'ACKED', result: { orderId: 'cuenta-juan', version: 1 } })
  })
})

// r5 #1: Unir por la cola. El POS nuevo manda `porCuenta: true`; la cola lo pasa a la fusión. El rechazo por POS viejo es definitivo
// (REJECTED, nunca RETRY: actualizar el POS no lo arregla un reintento).
describe('MERGE_ORDERS — porCuenta', () => {
  const unir = (id: string, payload: Record<string, unknown>) =>
    processIntents(baseParams([{ id, type: 'MERGE_ORDERS', payload: { orderId: 'o-destino', sourceOrderId: 'o-origen', ...payload } }]))

  it('sin la marca ⇒ la fusión recibe porCuenta: false', async () => {
    await unir('m-sin', {})
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'o-origen', STAFF, {
      porCuenta: false,
      esperado: undefined,
    })
  })

  it('con porCuenta: true ⇒ la fusión lo recibe', async () => {
    await unir('m-con', { porCuenta: true })
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'o-origen', STAFF, {
      porCuenta: true,
      esperado: undefined,
    })
  })

  it('el 409 de POS viejo ⇒ REJECTED con su código', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValue(
      new ConflictError('Actualiza la app para unir cuentas de barra separadas', 'TAB_SLOT_MERGE_NEEDS_UPDATE'),
    )
    const acks = await unir('m-viejo', {})
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'TAB_SLOT_MERGE_NEEDS_UPDATE' })
  })
})

// Ola 4: el SERVIDOR es el juez. La cola pasa `esperado` a anular y a unir; el 409 ORDER_MOVED es definitivo (REJECTED, nunca RETRY);
// un `esperado` mal formado ⇒ REJECTED INVALID_PAYLOAD sin tocar nada.
describe('Ola 4 — esperado en la cola', () => {
  const esperadoDeUnir = { destino: { tableId: 'ficha-1' }, origenes: [{ orderId: 'o-origen', tableId: 'mesa-3' }] }
  const unir = (id: string, payload: Record<string, unknown>) =>
    processIntents(baseParams([{ id, type: 'MERGE_ORDERS', payload: { orderId: 'o-destino', sourceOrderId: 'o-origen', ...payload } }]))
  const anular = (id: string, payload: Record<string, unknown>) =>
    processIntents(baseParams([{ id, type: 'CANCEL_ORDER', payload: { orderId: 'o-1', reason: 'x', ...payload } }]))

  it('MERGE_ORDERS con esperado ⇒ la fusión lo recibe', async () => {
    await unir('e-unir', { porCuenta: true, esperado: esperadoDeUnir })
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'o-origen', STAFF, {
      porCuenta: true,
      esperado: esperadoDeUnir,
    })
  })

  it('MERGE_ORDERS con esperado mal formado ⇒ REJECTED INVALID_PAYLOAD sin unir', async () => {
    const acks = await unir('e-unir-malo', { porCuenta: true, esperado: { destino: {} } })
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })

  it('MERGE_ORDERS con el 409 ORDER_MOVED ⇒ REJECTED ORDER_MOVED con sus orderIds', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValue(
      new ConflictError('Esa cuenta cambió de lugar; vuelve a elegirla.', 'ORDER_MOVED', { orderIds: ['o-origen'] }),
    )
    const acks = await unir('e-unir-movida', { porCuenta: true, esperado: esperadoDeUnir })
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_MOVED', details: { orderIds: ['o-origen'] } })
  })

  it('CANCEL_ORDER con esperado ⇒ la anulación lo recibe (6.º argumento)', async () => {
    await anular('e-anular', { esperado: { tableId: null } })
    expect((orderMobileService.cancelOrder as jest.Mock).mock.calls[0][5]).toEqual({ tableId: null })
  })

  it('CANCEL_ORDER sin esperado ⇒ como hoy (sin 6.º)', async () => {
    await anular('e-anular-hoy', {})
    expect((orderMobileService.cancelOrder as jest.Mock).mock.calls[0][5]).toBeUndefined()
  })

  it('CANCEL_ORDER con esperado mal formado ⇒ REJECTED INVALID_PAYLOAD sin anular', async () => {
    const acks = await anular('e-anular-malo', { esperado: { tableId: 7 } })
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.cancelOrder).not.toHaveBeenCalled()
  })

  it('CANCEL_ORDER con el 409 ORDER_MOVED ⇒ REJECTED ORDER_MOVED', async () => {
    ;(orderMobileService.cancelOrder as jest.Mock).mockRejectedValue(
      new ConflictError('Esa cuenta cambió de lugar; vuelve a elegirla.', 'ORDER_MOVED', { orderIds: ['o-1'] }),
    )
    const acks = await anular('e-anular-movida', { esperado: { tableId: 'mesa-3' } })
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_MOVED' })
  })
})

// Ola 4, cola sin red: la cuenta abierta sin red todavía no tiene id del servidor. `esperado.origenes[0].orderId` puede ser el id
// LOCAL del origen (el de `sourceLocalOrderId`); se compara ya traducido, como el origen.
describe('Ola 4 — unir un origen provisional en la cola', () => {
  // `clearAllMocks` no borra el rechazo que dejaron las pruebas de arriba.
  beforeEach(() => (orderMobileService.mergeOrders as jest.Mock).mockReset().mockResolvedValue(undefined))
  const lote = (esperado: Record<string, unknown>) =>
    processIntents(
      baseParams([
        { id: 'p-abrir', type: 'OPEN_TABLE', payload: { tableId: 'ficha-1', localOrderId: 'L-juan', customerName: 'Juan' } },
        {
          id: 'p-unir',
          type: 'MERGE_ORDERS',
          payload: { orderId: 'o-destino', sourceLocalOrderId: 'L-juan', porCuenta: true, esperado },
        },
      ]),
    )

  it('el origen con su id local ⇒ se une, y la fusión recibe el id del servidor', async () => {
    const acks = await lote({ destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'L-juan', tableId: 'ficha-1' }] })
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'cuenta-juan', STAFF, {
      porCuenta: true,
      esperado: { destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'cuenta-juan', tableId: 'ficha-1' }] },
    })
  })

  it('el origen provisional se movió ⇒ REJECTED ORDER_MOVED', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValue(
      new ConflictError('Esa cuenta cambió de lugar; vuelve a elegirla.', 'ORDER_MOVED', { orderIds: ['cuenta-juan'] }),
    )
    const acks = await lote({ destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'L-juan', tableId: 'ficha-1' }] })
    expect(acks[1]).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_MOVED' })
  })

  it('un id que no es el del origen (ni el local ni el del servidor) ⇒ REJECTED INVALID_PAYLOAD', async () => {
    const acks = await lote({ destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'L-otra', tableId: 'ficha-1' }] })
    expect(acks[1]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })
})

// Ola 5 (r9 #5): el acuse guardado conserva `details`; el reenvío devuelve los mismos `orderIds`.
describe('Ola 5 — acuse guardado de ORDER_MOVED', () => {
  beforeEach(() => (orderMobileService.mergeOrders as jest.Mock).mockReset().mockResolvedValue(undefined))
  const unir = (id: string) =>
    processIntents(
      baseParams([
        {
          id,
          type: 'MERGE_ORDERS',
          payload: {
            orderId: 'o-destino',
            sourceOrderId: 'o-origen',
            porCuenta: true,
            esperado: { destino: { tableId: null }, origenes: [{ orderId: 'o-origen', tableId: 'mesa-3' }] },
          },
        },
      ]),
    )

  it('el rechazo se guarda con sus details', async () => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockRejectedValue(
      new ConflictError('Esa cuenta cambió de lugar; vuelve a elegirla.', 'ORDER_MOVED', { orderIds: ['o-origen'] }),
    )
    await unir('g-1')
    const cierre = (prisma.posSyncIntent.updateMany as jest.Mock).mock.calls.find(c => c[0].data?.status === 'REJECTED')
    expect(cierre[0].data).toMatchObject({ errorCode: 'ORDER_MOVED', resultJson: { __detallesDelRechazo: { orderIds: ['o-origen'] } } })
  })

  it('el reenvío devuelve el mismo rechazo con los mismos details, sin volver a unir', async () => {
    ;(prisma.posSyncIntent.findUnique as jest.Mock).mockResolvedValue({
      status: 'REJECTED',
      errorCode: 'ORDER_MOVED',
      localRef: null,
      type: 'MERGE_ORDERS',
      resultJson: { __detallesDelRechazo: { orderIds: ['o-origen'] } },
    })
    const [ack] = await unir('g-1')
    expect(ack).toMatchObject({
      status: 'REJECTED',
      errorCode: 'ORDER_MOVED',
      message: 'Esa cuenta cambió de lugar; vuelve a elegirla.',
      details: { orderIds: ['o-origen'] },
    })
    expect(ack.result).toBeUndefined()
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })
})

// Ola 5 (r9 #3 y #6): el id provisional puede venir en el campo DIRECTO (se traduce igual), y dos campos que nombran cuentas
// distintas se rechazan.
describe('Ola 5 — referencias de la cuenta en la cola', () => {
  beforeEach(() => {
    ;(orderMobileService.mergeOrders as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(orderMobileService.cancelOrder as jest.Mock).mockReset().mockResolvedValue(undefined)
  })
  const abrirJuan = { id: 'r-abrir', type: 'OPEN_TABLE', payload: { tableId: 'ficha-1', localOrderId: 'L-juan', customerName: 'Juan' } }

  it('unir: el origen provisional en sourceOrderId ⇒ se traduce y une', async () => {
    const acks = await processIntents(
      baseParams([
        abrirJuan,
        {
          id: 'r-unir',
          type: 'MERGE_ORDERS',
          payload: {
            orderId: 'o-destino',
            sourceOrderId: 'L-juan',
            porCuenta: true,
            esperado: { destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'L-juan', tableId: 'ficha-1' }] },
          },
        },
      ]),
    )
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
    expect(orderMobileService.mergeOrders).toHaveBeenCalledWith(VENUE, 'o-destino', 'cuenta-juan', STAFF, {
      porCuenta: true,
      esperado: { destino: { tableId: 'mesa-3' }, origenes: [{ orderId: 'cuenta-juan', tableId: 'ficha-1' }] },
    })
  })

  it('unir: el destino provisional en orderId ⇒ se traduce', async () => {
    await processIntents(
      baseParams([
        abrirJuan,
        { id: 'r-unir-destino', type: 'MERGE_ORDERS', payload: { orderId: 'L-juan', sourceOrderId: 'o-origen', porCuenta: true } },
      ]),
    )
    expect((orderMobileService.mergeOrders as jest.Mock).mock.calls[0].slice(0, 3)).toEqual([VENUE, 'cuenta-juan', 'o-origen'])
  })

  it('unir: sourceOrderId y sourceLocalOrderId nombran cuentas distintas ⇒ REJECTED INVALID_PAYLOAD sin unir', async () => {
    const acks = await processIntents(
      baseParams([
        abrirJuan,
        {
          id: 'r-unir-choque',
          type: 'MERGE_ORDERS',
          payload: { orderId: 'o-destino', sourceOrderId: 'o-ana', sourceLocalOrderId: 'L-juan', porCuenta: true },
        },
      ]),
    )
    expect(acks[1]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })

  it('unir: esperado nombra otra cuenta que el origen ⇒ REJECTED INVALID_PAYLOAD', async () => {
    const acks = await processIntents(
      baseParams([
        abrirJuan,
        {
          id: 'r-unir-esperado-ajeno',
          type: 'MERGE_ORDERS',
          payload: {
            orderId: 'o-destino',
            sourceLocalOrderId: 'L-juan',
            porCuenta: true,
            esperado: { destino: { tableId: null }, origenes: [{ orderId: 'o-ana', tableId: 'ficha-1' }] },
          },
        },
      ]),
    )
    expect(acks[1]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })

  it('anular: la cuenta provisional en orderId ⇒ se traduce', async () => {
    await processIntents(baseParams([abrirJuan, { id: 'r-anular', type: 'CANCEL_ORDER', payload: { orderId: 'L-juan', reason: 'x' } }]))
    expect((orderMobileService.cancelOrder as jest.Mock).mock.calls[0].slice(0, 2)).toEqual([VENUE, 'cuenta-juan'])
  })

  it('anular: orderId y localOrderId nombran cuentas distintas ⇒ REJECTED INVALID_PAYLOAD sin anular', async () => {
    const acks = await processIntents(
      baseParams([
        abrirJuan,
        { id: 'r-anular-choque', type: 'CANCEL_ORDER', payload: { orderId: 'o-ana', localOrderId: 'L-juan', reason: 'x' } },
      ]),
    )
    expect(acks[1]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.cancelOrder).not.toHaveBeenCalled()
  })
})

// Ola 6 (r9 #6 / r10): los dos campos de una referencia deben ser la MISMA cuenta, también cuando el local trae un id real que no es
// alias de nada. Nunca gana uno en silencio.
describe('Ola 6 — dos campos de una referencia, sin ambigüedad', () => {
  beforeEach(() => {
    // La búsqueda del hijo de una división (`resolveFromSplitResult`) en una base sin filas.
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
    ;(orderMobileService.mergeOrders as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(orderMobileService.cancelOrder as jest.Mock).mockReset().mockResolvedValue(undefined)
  })
  const uno = (intent: Record<string, unknown>) => processIntents(baseParams([intent]))

  it('unir: sourceOrderId A y sourceLocalOrderId B (id real, sin alias) ⇒ REJECTED INVALID_PAYLOAD', async () => {
    const [ack] = await uno({
      id: 'u6-origen',
      type: 'MERGE_ORDERS',
      payload: { orderId: 'o-destino', sourceOrderId: 'o-ana', sourceLocalOrderId: 'o-luis', porCuenta: true },
    })
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })

  it('unir: orderId A y localOrderId B del destino ⇒ REJECTED INVALID_PAYLOAD', async () => {
    const [ack] = await uno({
      id: 'u6-destino',
      type: 'MERGE_ORDERS',
      payload: { orderId: 'o-ana', localOrderId: 'o-luis', sourceOrderId: 'o-origen', porCuenta: true },
    })
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.mergeOrders).not.toHaveBeenCalled()
  })

  it('anular: orderId A y localOrderId B (sin alias) ⇒ REJECTED INVALID_PAYLOAD', async () => {
    const [ack] = await uno({ id: 'u6-anular', type: 'CANCEL_ORDER', payload: { orderId: 'o-ana', localOrderId: 'o-luis', reason: 'x' } })
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(orderMobileService.cancelOrder).not.toHaveBeenCalled()
  })

  it('regresión: los dos campos con el MISMO id ⇒ une', async () => {
    const [ack] = await uno({
      id: 'u6-igual',
      type: 'MERGE_ORDERS',
      payload: { orderId: 'o-destino', sourceOrderId: 'o-ana', sourceLocalOrderId: 'o-ana', porCuenta: true },
    })
    expect(ack.status).toBe('ACKED')
    expect((orderMobileService.mergeOrders as jest.Mock).mock.calls[0][2]).toBe('o-ana')
  })
})
