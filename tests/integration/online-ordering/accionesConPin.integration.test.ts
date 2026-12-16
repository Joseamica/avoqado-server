// tests/integration/online-ordering/accionesConPin.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4d-2 (hz:a3cf9914:D28): el PIN del gerente que autoriza «Cancelar pedido», «Ya llegó» y
 * «Cancelar folio» se gasta DENTRO de la transacción que cambia el estado, junto con su bitácora (`autorizadoPor`). Si algo falla después
 * de gastarlo, se deshacen juntos el cambio, el gasto y la bitácora: el PIN queda libre (Codex plan r1 #12, «falta probar en base real»).
 * Y el reenvío con el MISMO token tras una respuesta perdida contesta `aplicadoAqui` sin escribir otra vez (opción A, 16-dic).
 */
import { randomUUID } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import * as retry from '@/utils/serializableRetry'
import type { AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego } from '@/services/online-ordering/llavesDeAutorizacion'
import { cancelarGuardado } from '@/services/online-ordering/alLlegar/cancelar.service'
import { cancelOnlineOrderByStaff } from '@/services/online-ordering/transitions.service'
import { mundoYaLlego } from './alLlegar.mundo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('Permisos 4d-2 · el PIN del gerente se gasta con el cambio, o no se gasta (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'pin4d2' })
  const { guardado, convertir } = m
  let cajeraSV = ''
  let gerenteSV = ''

  beforeAll(async () => {
    const gerente = await prisma.staff.create({
      data: { email: `itest-pin4d2-gerente-${m.RUN}@test.com`, firstName: 'Gerente', lastName: 'ITEST', active: true },
    })
    m.staffIds.push(gerente.id)
    gerenteSV = (await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: gerente.id, role: 'MANAGER' } })).id
    cajeraSV = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.cajeraA }, select: { id: true } })).id
    await prisma.venueSettings.upsert({
      where: { venueId: m.venueId },
      create: { venueId: m.venueId, managerPinOverrideEnabled: true },
      update: { managerPinOverrideEnabled: true },
    })
  })

  afterAll(async () => {
    // Sin venueId no se borra nada (la limpieza del negocio la hace el mundo).
    if (m.venueId) await prisma.permissionOverride.deleteMany({ where: { venueId: m.venueId } })
  })

  /** Un PIN que el gerente ya tecleó para la cajera, atado a `llave`. */
  async function pin(llave: string, permisos: string[]): Promise<AutorizacionAtada> {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId: m.venueId,
        token,
        permission: permisos[0],
        authorizedById: gerenteSV,
        requestedById: cajeraSV,
        operationKey: llave,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    })
    return { token, llave, permisos, pidio: cajeraSV, requerido: true }
  }

  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const bitacoras = (entityId: string, action: string) =>
    prisma.activityLog.findMany({ where: { venueId: m.venueId, entityId, action }, select: { data: true } })

  /**
   * La acción corre completa dentro de su transacción (cambio, gasto del PIN y bitácora) y, al final, la transacción falla (Codex plan r3:
   * antes fallaba justo después del gasto, sin llegar a la bitácora). Se comprueba ADENTRO que el gasto y la bitácora sí se escribieron,
   * para que «afuera no hay nada» demuestre que se revirtieron juntos.
   */
  async function fallaAlFinalDeLaTx(token: string, accion: () => Promise<unknown>) {
    const conGerente = (db: any): Promise<number> =>
      db.activityLog.count({ where: { venueId: m.venueId, data: { path: ['autorizadoPor'], equals: gerenteSV } } })
    const antes = await conGerente(prisma)
    let adentro: { gastado: boolean; bitacoras: number } | undefined
    const real = retry.withDeadlockRetry
    const espia = jest.spyOn(retry, 'withDeadlockRetry').mockImplementation(((fn: any, op: any) =>
      real(async (tx: any) => {
        const r = await fn(tx)
        const f = await tx.permissionOverride.findUnique({ where: { token }, select: { consumedAt: true } })
        if (!f?.consumedAt) return r // esta transacción no gastó el PIN
        adentro = { gastado: true, bitacoras: (await conGerente(tx)) - antes }
        throw new Error('falla al final de la transacción')
      }, op)) as typeof real)
    try {
      await expect(accion()).rejects.toThrow('falla al final de la transacción')
      expect(adentro).toEqual({ gastado: true, bitacoras: 1 })
    } finally {
      espia.mockRestore()
    }
  }

  it('«Cancelar pedido» (guardado): si falla tras gastar, nada cambia y el PIN queda libre; si no, un cambio, un gasto y una bitácora; el reenvío contesta aplicadoAqui', async () => {
    const g = await guardado()
    const a = await pin(llaveDeGuardado(g.id), ['orders:cancel-unpaid'])
    const cancelar = () => cancelarGuardado({ venueId: m.venueId, guardadoId: g.id, por: 'CAJA', staffId: m.cajeraA, autorizacion: a })

    await fallaAlFinalDeLaTx(a.token, cancelar)
    expect((await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('GUARDADO')
    expect(await delPin(a.token)).toEqual({ consumedAt: null, consumedRoute: null })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toHaveLength(0)

    expect(await cancelar()).toEqual({ outcome: 'CANCELADO' })
    expect((await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('CANCELADO')
    expect(await delPin(a.token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: a.llave })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toEqual([
      { data: expect.objectContaining({ autorizadoPor: gerenteSV }) },
    ])

    // Respuesta perdida: el mismo token otra vez.
    expect(await cancelar()).toEqual({ outcome: 'CANCELADO', aplicadoAqui: true })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toHaveLength(1)
  })

  it('«Ya llegó»: si falla tras gastar, no nace la cuenta y el PIN queda libre; si no, nace una cuenta y el reenvío contesta aplicadoAqui', async () => {
    const g = await guardado()
    const a = await pin(llaveDeYaLlego(g.id), ['orders:update', 'payments:create'])

    await fallaAlFinalDeLaTx(a.token, () => convertir(g.id, { autorizacion: a }))
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(0)
    expect((await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('GUARDADO')
    expect(await delPin(a.token)).toEqual({ consumedAt: null, consumedRoute: null })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_ARRIVED')).toHaveLength(0)

    const r = await convertir(g.id, { autorizacion: a })
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(r).not.toHaveProperty('aplicadoAqui')
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(1)
    expect(await delPin(a.token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: a.llave })
    expect(await bitacoras(g.id, 'ONLINE_ORDER_ARRIVED')).toEqual([{ data: expect.objectContaining({ autorizadoPor: gerenteSV }) }])

    const otraVez = await convertir(g.id, { autorizacion: a })
    expect(otraVez).toMatchObject({ outcome: 'OK', aplicadoAqui: true, orderId: (r as { orderId?: string }).orderId })
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(1)
    expect(await bitacoras(g.id, 'ONLINE_ORDER_ARRIVED')).toHaveLength(1)
  })

  it('«Cancelar folio»: si falla tras gastar, el folio sigue igual y el PIN queda libre; si no, se cancela con su bitácora y el reenvío contesta aplicadoAqui', async () => {
    const g = await guardado()
    const r = (await convertir(g.id)) as { outcome: string; orderId?: string }
    expect(r.outcome).toBe('OK')
    const orderId = r.orderId!
    const enLinea = () =>
      prisma.onlineOrder.findFirstOrThrow({ where: { orderId, venueId: m.venueId }, select: { id: true, status: true } })
    const cuenta = () => prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })
    const antes = await enLinea()
    const cuentaAntes = await cuenta()
    const a = await pin(llaveDeFolio('cancelar', orderId), ['orders:cancel-unpaid'])
    const cancelar = () => cancelOnlineOrderByStaff({ venueId: m.venueId, orderId, staffId: m.cajeraA, autorizacion: a })

    await fallaAlFinalDeLaTx(a.token, cancelar)
    expect((await enLinea()).status).toBe(antes.status)
    expect(await cuenta()).toEqual(cuentaAntes)
    expect(await delPin(a.token)).toEqual({ consumedAt: null, consumedRoute: null })
    expect(await bitacoras(antes.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toHaveLength(0)

    expect(await cancelar()).toMatchObject({ outcome: 'OK' })
    expect((await enLinea()).status).not.toBe(antes.status)
    expect((await cuenta()).status).not.toBe(cuentaAntes.status)
    expect(await delPin(a.token)).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: a.llave })
    expect(await bitacoras(antes.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toEqual([
      { data: expect.objectContaining({ autorizadoPor: gerenteSV }) },
    ])

    expect(await cancelar()).toMatchObject({ outcome: 'OK', aplicadoAqui: true })
    expect(await bitacoras(antes.id, 'ONLINE_ORDER_CANCELLED_BY_STAFF')).toHaveLength(1)
  })
})
