import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { promisify } from 'util'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { recordFastPayment } from '@/services/tpv/payment.tpv.service'
import { closeShiftForVenue, getCurrentShift, getShiftsSummary } from '@/services/tpv/shift.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { DESDE_ENCARGOS, alta, cuentaDeEncargo, escenarioDeEncargos, mover } from '../../__helpers__/encargos'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120_000)

const HORA = 60 * 60_000

/**
 * Encargos, bloque 1a-2, tarea 10: el dinero de un encargo es del turno que lo cobró; la venta, del turno en que quedó pagada completa.
 */
describe('Encargos: en qué turno es venta', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const sucursales: string[] = []
  let v = ''
  let vendedora = ''
  let ana = ''
  let beto = ''

  beforeEach(async () => {
    v = await sucursal()
    sucursales.push(v)
    ;[vendedora, ana, beto] = [await persona(v), await persona(v), await persona(v)]
  })
  afterAll(async () => {
    for (const id of sucursales) await limpiarNegocioDePrueba(id)
    await limpiar()
  })

  const encargo = async (cuenta: Parameters<typeof cuentaDeEncargo>[1]) => {
    const { id } = await crearEncargo(v, alta(await cliente(v)), { staffId: vendedora, verCostos: false, verLiga: false })
    return cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), cuenta)
  }
  const normal = (total: number) =>
    prisma.order.create({
      data: {
        venueId: v,
        orderNumber: randomUUID(),
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: total,
        taxAmount: 0,
        total,
        remainingBalance: total,
        servedById: vendedora,
        items: { create: { productName: 'Collar', quantity: 1, unitPrice: total, taxAmount: 0, total } },
      },
    })
  const abrir = async (startTime = new Date()) => (await prisma.shift.create({ data: { venueId: v, staffId: ana, startTime } })).id
  const turno = async (id: string) => {
    const { totalSales, totalOrders } = await prisma.shift.findUniqueOrThrow({ where: { id } })
    return { dinero: Number(totalSales), ventas: totalOrders }
  }
  const cuenta = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })
  /** Lo que ve el dueño al abrir el turno, sin la hora en que lo abrió. */
  const detalle = async (id: string) => {
    const { totalSales, totalOrders, orders, stats, topProducts, staffBreakdown } = await getShiftById(v, id)
    return {
      dinero: totalSales,
      ventas: totalOrders,
      cuentas: orders.map((o: any) => ({ id: o.id, total: o.total, atendio: o.staffId })),
      cobros: stats.totalPayments,
      ventasDe: stats.totalOrders,
      promedio: stats.avgOrderValue,
      piezas: topProducts.length,
      personas: Object.fromEntries(staffBreakdown.map((p: any) => [p.staffId, { dinero: p.sales, ventas: p.ordersCount }])),
    }
  }
  const enLaTerminal = async () => {
    const { staffSales } = await getShiftsSummary(v, { startTime: new Date(Date.now() - 24 * HORA).toISOString() } as never)
    return Object.fromEntries(staffSales.map(p => [p.staffId, { dinero: p.totalSales, ventas: p.totalOrders }]))
  }
  const [[, , manual]] = COBROS_DE_60

  describe.each(COBROS_DE_60)('liquida %s', (nombre, _metodo, cobra) => {
    it('el abono en el turno A y el saldo en el B: la venta es sólo de B, con su total; el dinero, de cada uno', async () => {
      const A = await abrir(new Date(Date.now() - HORA))
      const { id: orderId } = await encargo({ total: 120 })
      await cobra({ venueId: v, staffId: ana, orderId })
      expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
      expect((await cuenta(orderId)).shiftId).toBeNull()
      expect((await getCurrentShift(v))?.totalOrders).toBe(0)

      const cierreDeA = await closeShiftForVenue(v, A)
      expect(cierreDeA.totalOrders).toBe(0)
      const antes = await detalle(A)
      expect(antes).toEqual({
        dinero: 60,
        ventas: 0,
        cuentas: [],
        cobros: 1,
        ventasDe: 0,
        promedio: 0,
        piezas: 0,
        personas: { [ana]: { dinero: 60, ventas: 0 } },
      })

      const B = await abrir()
      await cobra({ venueId: v, staffId: beto, orderId })
      expect(await cuenta(orderId)).toMatchObject({ paymentStatus: 'PAID', shiftId: B })
      expect(await turno(B)).toEqual({ dinero: 60, ventas: 1 })
      expect((await getCurrentShift(v))?.totalOrders).toBe(1)
      const [activo] = await SharedQueryService.getActiveShifts(v)
      expect(activo.ordersCount).toBe(1)
      const deB = {
        dinero: 60,
        ventas: 1,
        cuentas: [{ id: orderId, total: 120, atendio: vendedora }],
        cobros: 1,
        ventasDe: 1,
        promedio: 120, // lo que vendió, aunque en este turno sólo entraron $60
        piezas: 1,
        personas: { [beto]: { dinero: 60, ventas: 1 } },
      }
      expect(await detalle(B)).toEqual(deB)

      // El cierre vuelve a contar desde los cobros.
      const cierreDeB = await closeShiftForVenue(v, B)
      expect(cierreDeB.totalOrders).toBe(1)
      expect((cierreDeB.reportData as any).sales).toMatchObject({ total: 60, totalOrders: 1 })
      expect(await detalle(B)).toEqual(deB)
      expect(await detalle(A)).toEqual(antes)
      expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
    })

    it('el abono y el saldo en el mismo turno: una venta, de quien cobró el saldo, y cada cobro de quien lo hizo', async () => {
      const A = await abrir()
      const { id: orderId } = await encargo({ total: 120 })
      await manual({ venueId: v, staffId: ana, orderId })
      await cobra({ venueId: v, staffId: beto, orderId })
      expect(await turno(A)).toEqual({ dinero: 120, ventas: 1 })
      const personas = { [ana]: { dinero: 60, ventas: 0 }, [beto]: { dinero: 60, ventas: 1 } }
      expect((await detalle(A)).personas).toEqual(personas)
      expect(await enLaTerminal()).toEqual(personas)
      expect((await cuenta(orderId)).servedById).toBe(vendedora)
      expect((await closeShiftForVenue(v, A)).totalOrders).toBe(1)
    })

    it('sin turno abierto: queda pagada y no es venta de ninguno', async () => {
      const A = await abrir(new Date(Date.now() - HORA))
      const { id: orderId } = await encargo({ total: 120 })
      await cobra({ venueId: v, staffId: ana, orderId })
      await closeShiftForVenue(v, A)
      await cobra({ venueId: v, staffId: ana, orderId })
      expect(await cuenta(orderId)).toMatchObject({ paymentStatus: 'PAID', shiftId: null })
      expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
      const B = await abrir()
      expect(await turno(B)).toEqual({ dinero: 0, ventas: 0 })
    })

    it('dos cobros a la vez por el saldo: una sola venta', async () => {
      const A = await abrir()
      const { id: orderId } = await encargo({ total: 120 })
      await manual({ venueId: v, staffId: ana, orderId })
      const intentos = await Promise.allSettled([
        cobra({ venueId: v, staffId: ana, orderId }),
        cobra({ venueId: v, staffId: beto, orderId }),
      ])
      const entraron = intentos.filter(i => i.status === 'fulfilled').length
      expect(entraron).toBeGreaterThanOrEqual(1)
      expect(await cuenta(orderId)).toMatchObject({ paymentStatus: 'PAID', shiftId: A })
      const cobros = await prisma.payment.count({ where: { orderId, status: 'COMPLETED' } })
      expect(await turno(A)).toEqual({ dinero: 60 * cobros, ventas: 1 })
      expect((await detalle(A)).ventas).toBe(1)
      expect((await closeShiftForVenue(v, A)).totalOrders).toBe(1)
    })

    it('una cuenta que no es de un encargo cuenta en su primer cobro, como siempre', async () => {
      const A = await abrir()
      const { id: orderId } = await normal(120)
      await cobra({ venueId: v, staffId: ana, orderId })
      expect(await turno(A)).toEqual({ dinero: 60, ventas: 1 })
      await cobra({ venueId: v, staffId: beto, orderId })
      expect(await turno(A)).toEqual({ dinero: 120, ventas: 1 })
      expect((await cuenta(orderId)).shiftId).toBeNull()
      expect((await detalle(A)).personas).toMatchObject({ [vendedora]: { dinero: 0, ventas: 1 } })
      expect(await enLaTerminal()).toEqual({ [ana]: { dinero: 60, ventas: 1 }, [beto]: { dinero: 60, ventas: 1 } })
    })
  })

  // Las dos puertas donde el banco ya cobró: el dinero entra aunque la cuenta no deba nada.
  it.each(COBROS_DE_60.filter(([, metodo]) => ['CREDIT_CARD', 'CRYPTOCURRENCY'].includes(metodo)))(
    'perdonada sin turno, y después llega %s: ni turno ni fecha nuevos, y el dinero es del turno que lo cobró',
    async (_nombre, _metodo, cobra) => {
      const A = await abrir()
      const { id: orderId, createdAt } = await encargo({
        total: 60,
        abonos: [{ importe: 60, cuando: new Date(Date.now() - 48 * HORA), mas: { processedById: ana } }],
        pagadaEn: new Date(Date.now() - 24 * HORA),
      })
      expect(await turno(A)).toEqual({ dinero: 0, ventas: 0 })
      await cobra({ venueId: v, staffId: beto, orderId })
      expect(await cuenta(orderId)).toMatchObject({ paymentStatus: 'PAID', shiftId: null, createdAt })
      expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
      expect(await detalle(A)).toMatchObject({ dinero: 60, ventas: 0, cuentas: [], personas: { [beto]: { dinero: 60, ventas: 0 } } })
      expect((await closeShiftForVenue(v, A)).totalOrders).toBe(0)
    },
  )

  it('perdonada completa, sin un solo cobro, y después llega la tarjeta: tampoco', async () => {
    const A = await abrir()
    const { id: orderId } = await encargo({ total: 0, pagadaEn: new Date() })
    await COBROS_DE_60[1][2]({ venueId: v, staffId: beto, orderId })
    expect((await cuenta(orderId)).shiftId).toBeNull()
    expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
  })

  it('el saldo cobrado dos veces en el mismo turno: la venta es de quien la dejó pagada', async () => {
    const A = await abrir()
    const { id: orderId } = await encargo({ total: 60 })
    await manual({ venueId: v, staffId: beto, orderId })
    await COBROS_DE_60[1][2]({ venueId: v, staffId: ana, orderId })
    const personas = { [ana]: { dinero: 60, ventas: 0 }, [beto]: { dinero: 60, ventas: 1 } }
    expect((await detalle(A)).personas).toEqual(personas)
    expect(await enLaTerminal()).toEqual(personas)
  })

  it('sin turnos en el negocio: la terminal se la cuenta a quien cobró el saldo', async () => {
    const { id: orderId } = await encargo({ total: 120 })
    await manual({ venueId: v, staffId: ana, orderId })
    expect(await enLaTerminal()).toEqual({ [ana]: { dinero: 60, ventas: 0 } })
    await manual({ venueId: v, staffId: beto, orderId })
    expect(await enLaTerminal()).toEqual({ [ana]: { dinero: 60, ventas: 0 }, [beto]: { dinero: 60, ventas: 1 } })
  })

  it('el ticket promedio es de lo que vendió el turno: ni los abonos ni sus devoluciones, y la propina tampoco', async () => {
    const A = await abrir()
    const promedio = async () => (await detalle(A)).promedio
    const pagar = async (orderId: string, pesos: string, tipAmount = '0') => {
      const source = 'OTHER' as const
      const monto = { orderId, amount: pesos, tipAmount, taxAmount: '0', discountAmount: '0' }
      return (await createManualPayment(v, ana, { ...monto, method: 'BANK_TRANSFER', source })).id
    }
    const devolver = (paymentId: string, pesos: number, desde: Partial<typeof DESDE_ENCARGOS> = {}) =>
      issueRefund({ ...desde, venueId: v, paymentId, amount: pesos * 100, reason: 'RETURNED_GOODS', staffId: ana })
    const collar = await pagar((await normal(100)).id, '100')
    const { id: orderId } = await encargo({ total: 120 })
    const abono = await pagar(orderId, '60')
    expect(await promedio()).toBe(100)
    await devolver(abono, 60, DESDE_ENCARGOS)
    expect(await promedio()).toBe(100)
    const saldo = await pagar(orderId, '120', '15')
    expect(await promedio()).toBe(110)
    // Ya es venta: lo que se le devuelve baja el promedio, igual que en la de al lado.
    await devolver(saldo, 135, DESDE_ENCARGOS)
    expect(await promedio()).toBe(50)
    await devolver(collar, 30)
    expect(await promedio()).toBe(35)
  })

  it('una cuenta sin renglones: el abono tampoco cuenta como venta', async () => {
    const A = await abrir()
    const { id: orderId } = await encargo({ total: 120 })
    await prisma.orderItem.deleteMany({ where: { orderId } })
    await manual({ venueId: v, staffId: ana, orderId })
    expect(await turno(A)).toEqual({ dinero: 60, ventas: 0 })
  })

  it('reatribuir cobros a turnos se niega si hay uno de un encargo, y no toca nada', async () => {
    const hace = (horas: number) => new Date(Date.now() - horas * HORA)
    const correr = () =>
      promisify(execFile)(
        'node_modules/.bin/tsx',
        ['scripts/reatribuir-cobros-al-turno.ts', '--venue', v, '--staff', ana, '--desde', hace(48).toISOString().slice(0, 10)],
        { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } },
      )
    await mover(await normal(60), 60, hace(1))
    expect((await correr()).stdout).toContain('SIMULACIÓN')

    const { id: orderId } = await encargo({ total: 120, abonos: [{ importe: 60, cuando: hace(1) }] })
    await expect(correr()).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/No se escribió NADA[^]*encargo/) })
    expect(await prisma.payment.findFirst({ where: { orderId } })).toMatchObject({ shiftId: null })
  })

  it('el pago rápido de la terminal sigue contando una venta', async () => {
    const A = await abrir()
    await recordFastPayment(
      v,
      {
        venueId: v,
        amount: 5000,
        tip: 0,
        status: 'COMPLETED',
        method: 'CASH',
        source: 'TPV',
        splitType: 'FULLPAYMENT',
        staffId: ana,
        paidProductsId: [],
        currency: 'MXN',
        idempotencyKey: randomUUID(),
        isInternational: false,
      } as never,
      ana,
    )
    expect(await turno(A)).toEqual({ dinero: 50, ventas: 1 })
  })
})
