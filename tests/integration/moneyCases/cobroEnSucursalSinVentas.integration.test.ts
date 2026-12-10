/**
 * Bandeja de casos de dinero (hz:cf0cb7d8:D4, dirección «B» del founder, 10-dic), contra Postgres de verdad: el aviso
 * «dinero ya cobrado en una sucursal con las ventas apagadas» que el SERVIDOR escribe en la bitácora después de guardar el cobro
 * abre UN caso por cobro en la corrida de 6 h. Sin tocar el registro de los cobros.
 */
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
// El aviso se escribe con `logAction`, que la configuración de integración deja en `jest.fn()`: aquí va el de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { avisarDineroEnSucursalSinVentas } from '@/services/shared/dineroYaRecibido'
import {
  ACCION_DEL_AVISO,
  AVISOS_POR_CORRIDA,
  abrirCasosDeCobrosEnSucursalSinVentas,
  CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
} from '@/services/moneyCases/cobrosEnSucursalSinVentas'
import { crearFixture, exigirBaseDesechable, type Fixture } from '../payments/webhookCheckpoint.fixture'

let f: Fixture
const DIA = 24 * 3_600_000

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('csv')
})
afterEach(async () => {
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
})

/** Un cobro ya guardado (como lo deja cualquiera de los caminos que cobran). */
const cobro = async (amount = '100.00', tip = '15.00') => {
  const orden = await f.nuevaVenta(Number(amount))
  return prisma.payment.create({
    data: {
      venueId: f.venueId,
      orderId: orden.id,
      amount: new Prisma.Decimal(amount),
      tipAmount: new Prisma.Decimal(tip),
      method: 'CREDIT_CARD',
      source: 'TPV',
      status: 'COMPLETED',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(amount),
    },
    select: { id: true, orderId: true },
  })
}
/** El aviso tal cual lo deja `avisarDineroEnSucursalSinVentas` (`logAction` con el detalle de quien cobró). */
const aviso = (data: Record<string, unknown>, hace = 0) =>
  prisma.activityLog.create({
    data: {
      venueId: f.venueId,
      action: ACCION_DEL_AVISO,
      entity: 'Venue',
      entityId: f.venueId,
      data: data as Prisma.InputJsonValue,
      createdAt: new Date(Date.now() - hace),
    },
  })
const casos = () =>
  prisma.moneyAnomaly.findMany({ where: { venueId: f.venueId, category: CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS }, take: 50 })

describe('D4 · el cobro en una sucursal con las ventas apagadas abre su caso (desde el aviso de la bitácora)', () => {
  it('🔴 un aviso con su cobro abre UN caso con negocio, monto (cobro + propina) y plazo; otra corrida no abre otro', async () => {
    const p = await cobro('100.00', '15.00')
    await aviso({ via: 'cobro-de-cuenta', paymentId: p.id, orderId: p.orderId, amount: '100' })

    expect(await abrirCasosDeCobrosEnSucursalSinVentas()).toBeGreaterThanOrEqual(1)
    await abrirCasosDeCobrosEnSucursalSinVentas()

    const [caso, ...otros] = await casos()
    expect(otros).toHaveLength(0)
    expect(caso).toMatchObject({
      stripeEventId: `sucursal-sin-ventas:${p.id}`,
      venueId: f.venueId,
      amount: new Prisma.Decimal('115.00'),
      owner: 'Avoqado',
      resolvedAt: null,
    })
    expect(caso.dueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * DIA)
    expect(caso.expectedState).toMatchObject({ venueId: f.venueId, paymentId: p.id, orderId: p.orderId })
    expect(caso.observedState).toMatchObject({ via: 'cobro-de-cuenta' })
  })

  it('🔴 dos avisos del mismo cobro dan un solo caso, y uno cerrado no se reabre', async () => {
    const p = await cobro()
    await aviso({ via: 'cobro-de-cuenta', paymentId: p.id, orderId: p.orderId })
    await abrirCasosDeCobrosEnSucursalSinVentas()
    await prisma.moneyAnomaly.updateMany({
      where: { venueId: f.venueId },
      data: { resolvedAt: new Date(), resolvedBy: 'staff-1', resolution: 'Explicado', resolutionKind: 'EXPLICADO' },
    })
    await aviso({ via: 'cobro-de-cuenta', paymentId: p.id, orderId: p.orderId })

    await abrirCasosDeCobrosEnSucursalSinVentas()

    const todos = await casos()
    expect(todos).toHaveLength(1)
    expect(todos[0].resolvedAt).not.toBeNull()
  })

  it('🔴 un aviso sin el cobro (checkout de Stripe) abre su caso por la sesión, sin monto', async () => {
    await aviso({ via: 'checkout-stripe', stripeSessionId: 'cs_test_csv_1' })

    await abrirCasosDeCobrosEnSucursalSinVentas()

    const [caso] = await casos()
    expect(caso).toMatchObject({ stripeEventId: 'sucursal-sin-ventas:cs_test_csv_1', amount: null })
    expect(caso.observedState).toMatchObject({ via: 'checkout-stripe', stripeSessionId: 'cs_test_csv_1' })
  })

  it('🔴 con el lote lleno, entra primero el aviso más viejo (no se sale de la ventana detrás del tope; Codex r6 #2)', async () => {
    // 500 avisos nuevos cuyas llaves van ANTES en orden alfabético, y uno de hace 29 días cuya llave va al final: ordenar por llave lo
    // dejaba fuera de esta corrida y, pasado el día 30, para siempre.
    await prisma.activityLog.createMany({
      data: Array.from({ length: AVISOS_POR_CORRIDA }, (_, i) => ({
        venueId: f.venueId,
        action: ACCION_DEL_AVISO,
        entity: 'Venue',
        entityId: f.venueId,
        data: { via: 'cobro-de-cuenta', paymentId: `aaa-${f.fixture}-${String(i).padStart(3, '0')}` },
      })),
    })
    await aviso({ via: 'cobro-de-cuenta', paymentId: `zzz-${f.fixture}` }, 29 * DIA)

    await abrirCasosDeCobrosEnSucursalSinVentas()

    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: `sucursal-sin-ventas:zzz-${f.fixture}` } })).toBe(1)
  })

  it('no lee avisos de hace más de 30 días', async () => {
    const p = await cobro()
    await aviso({ via: 'cobro-de-cuenta', paymentId: p.id }, 31 * DIA)
    await abrirCasosDeCobrosEnSucursalSinVentas()
    expect(await casos()).toHaveLength(0)
  })

  it('🔴 de punta a punta: el aviso real de `avisarDineroEnSucursalSinVentas` abre el caso', async () => {
    const p = await cobro('80.00', '0')
    await avisarDineroEnSucursalSinVentas(f.venueId, { via: 'pago-rapido', paymentId: p.id, orderId: p.orderId }, true)
    await f.esperar(async () => (await prisma.activityLog.count({ where: { venueId: f.venueId, action: ACCION_DEL_AVISO } })) > 0)

    await abrirCasosDeCobrosEnSucursalSinVentas()

    expect(await casos()).toEqual([
      expect.objectContaining({ stripeEventId: `sucursal-sin-ventas:${p.id}`, amount: new Prisma.Decimal('80.00') }),
    ])
  })
})
