import { randomUUID } from 'crypto'
import { getBasicMetricsData } from '@/services/dashboard/generalStats.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { DESDE_ENCARGOS, alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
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

const ZONA = 'America/Mexico_City'
const UN_DIA = 24 * 60 * 60_000

/** Lo acordado de un encargo sólo cambia al aprobar: devolver un abono no le quita nada, se escoja por importe o por producto. */
describe('Encargos: un abono devuelto vuelve a deberse', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(() => limpiarNegocioDePrueba(v))
  afterAll(limpiar)

  const RENGLONES = [500, 1000].map(unitPrice => ({ concept: 'Trabajo', quantity: 1, unitPrice }))
  /** $1,500: una pieza de $500 y otra de $1,000. */
  const deEncargo = async () => {
    const draft = borrador({ pieces: RENGLONES.map(r => pieza({ lines: [r] })) })
    const { id } = await crearEncargo(v, alta(await cliente(v), { draft }), { staffId, verCostos: false, verLiga: false })
    await aprobar(id)
    return (await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)).id
  }
  /** Lo mismo, sin encargo: una cuenta de mostrador. */
  const normal = async () => {
    const importes = { contratoDePrecio: 'IVA_INCLUIDO', subtotal: 1500, taxAmount: 0, total: 1500, remainingBalance: 1500 } as const
    const create = [500, 1000].map(total => ({ productName: 'Producto', quantity: 1, unitPrice: total, taxAmount: 0, total }))
    return (await prisma.order.create({ data: { venueId: v, orderNumber: randomUUID(), ...importes, items: { create } } })).id
  }

  const pagar = async (orderId: string, pesos: number) => {
    const gratis = { tipAmount: '0', taxAmount: '0', discountAmount: '0' }
    await createManualPayment(v, staffId, { orderId, amount: String(pesos), ...gratis, method: 'BANK_TRANSFER', source: 'OTHER' })
    return prisma.payment.findFirstOrThrow({ where: { orderId, type: { not: 'REFUND' } }, orderBy: { createdAt: 'desc' } })
  }
  /** La pieza de $500. */
  const porProducto = async (orderId: string, paymentId: string, desde: Partial<typeof DESDE_ENCARGOS> = DESDE_ENCARGOS) => {
    const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId, total: 500 } })
    return issueRefund({
      ...desde,
      venueId: v,
      paymentId,
      items: [{ orderItemId, quantity: 1 }],
      reason: 'RETURNED_GOODS',
      staffId,
    })
  }
  const enLaTerminal = (paymentId: string) =>
    recordRefund(
      v,
      {
        venueId: v,
        originalPaymentId: paymentId,
        amount: 50_000,
        reason: 'CUSTOMER_REQUEST',
        authorizationNumber: '123456',
        referenceNumber: randomUUID(),
        isPartialRefund: false,
        currency: 'MXN',
      },
      staffId,
    )

  const saldo = async (id: string) => {
    const o = await prisma.order.findUniqueOrThrow({ where: { id } })
    return { pagado: Number(o.paidAmount), falta: Number(o.remainingBalance), estado: o.paymentStatus }
  }
  const dias = async (desde: string, hasta: string) => {
    const filtros = {
      startDate: inicioDelDiaDeNegocio(desde, ZONA).toISOString(),
      endDate: finDelDiaDeNegocio(hasta, ZONA).toISOString(),
      timezone: ZONA,
      diaDeNegocio: true,
      includePrepaid: true,
    }
    const { summary: s } = await getSalesSummary(v, filtros)
    return { abonos: s.workOrderPayments, neto: s.totalCollected, ventas: s.netSales, reembolsos: s.refunds }
  }

  it.each([
    ['por producto en el panel', porProducto],
    ['en la terminal', (_: string, paymentId: string) => enLaTerminal(paymentId)],
  ])('%s: se vuelve a deber, y cada día dice lo que entró', async (_, devolver) => {
    const orderId = await deEncargo()
    await devolver(orderId, (await pagar(orderId, 500)).id)
    expect(await saldo(orderId)).toEqual({ pagado: 0, falta: 1500, estado: 'PARTIAL' })
    // Todo eso fue ayer.
    for (const { id, createdAt } of await prisma.payment.findMany({ where: { orderId } }))
      await prisma.payment.update({ where: { id }, data: { createdAt: new Date(+createdAt - UN_DIA) } })

    await pagar(orderId, 1500)
    expect(await saldo(orderId)).toEqual({ pagado: 1500, falta: 0, estado: 'PAID' })

    const [ayer, hoy] = [hoyDeNegocio(ZONA, new Date(Date.now() - UN_DIA)), hoyDeNegocio(ZONA)]
    const sinVentas = { abonos: 0, neto: 0, ventas: 0, reembolsos: 0 }
    expect(await dias(ayer, ayer)).toEqual(sinVentas) // entraron $500 y salieron $500
    const conLaVenta = { ...sinVentas, neto: 1500, ventas: 1500 }
    expect(await dias(hoy, hoy)).toEqual(conLaVenta)
    expect(await dias(ayer, hoy)).toEqual(conLaVenta)
  })

  it.each([
    ['de un encargo', deEncargo],
    ['normal', normal],
  ])('una cuenta %s pagada completa no se reabre: se regresó una pieza, e Inicio sigue diciendo lo vendido', async (_, abrir) => {
    const orderId = await abrir()
    await porProducto(orderId, (await pagar(orderId, 1500)).id, abrir === deEncargo ? DESDE_ENCARGOS : {})
    expect(await saldo(orderId)).toEqual({ pagado: 1500, falta: 0, estado: 'PAID' })

    const hoy = hoyDeNegocio(ZONA)
    const rango = { fromDate: inicioDelDiaDeNegocio(hoy, ZONA).toISOString(), toDate: finDelDiaDeNegocio(hoy, ZONA).toISOString() }
    const { summary, performanceByWeekday } = await getBasicMetricsData(v, rango, { diaDeNegocio: true })
    expect({ ...summary, barra: performanceByWeekday[new Date(hoy).getUTCDay()] }).toMatchObject({
      totalAmount: 1500,
      salesAmount: 1500,
      salesCount: 1,
      barra: 1500,
    })
  })

  it('una cuenta que no es de un encargo, por producto, sigue igual: se regresó el producto y no se vuelve a cobrar', async () => {
    const orderId = await normal()
    await porProducto(orderId, (await pagar(orderId, 500)).id, {})
    expect(await saldo(orderId)).toEqual({ pagado: 500, falta: 1000, estado: 'PARTIAL' })
  })
})
