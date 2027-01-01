import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { getPayLaterAgingReport } from '@/services/dashboard/reports.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { abrirCasosDelVigilante, type CandidatoDelVigilante } from '@/services/moneyCases/casosDelVigilante'
import { attachCustomerToOrder, attachCustomerToPayment } from '@/services/mobile/order.mobile.service'
import { CERRADA_SIN_COBRO } from '@/services/shared/cuentaDeEncargo'
import { previewSaleStamp } from '@/services/shared/loyaltyOnLateCustomer'
import { findPaidButOpenOrders } from '@/services/shared/pagadaPeroAbierta'
import { quitarPuntosPorReembolso } from '@/services/shared/puntosAlReembolsar'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { addCustomerToOrder } from '@/services/tpv/order.tpv.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { conEncargo, type Actor } from '@/services/workOrders/candado'
import { aprobarPorLiga, cancelar } from '@/services/workOrders/cotizacion.service'
import { abrirAdicionalEnTx, abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import { deshacerEntrega, entregar, perdonar } from '@/services/workOrders/entregar.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import { reverseStampForOrder } from '@/services/wallet/stampLedger.service'
import { diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { alta, borrador, cuentaDeEncargo, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
import { fotoQuieta, loQueCambio } from '../../__helpers__/loQueCambio'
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
const D = (n: number) => new Prisma.Decimal(n)
/** El día de negocio de hace `n` días, y su mediodía. */
const elDia = (n: number) => diaDeNegocioDe(new Date(Date.now() - n * 24 * 60 * 60_000), ZONA)
const haceDias = (n: number) => new Date(+inicioDelDiaDeNegocio(elDia(n), ZONA) + 8 * 60 * 60_000)

/** Encargos, bloque 1a-3a, tarea 7: cancelar uno que ya recibió dinero. Sin dinero sigue como siempre: está en `cotizacion`. */
describe('Encargos: cancelar con dinero', () => {
  const { sucursal, persona, cliente, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(async () => {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: v } })
    await limpiarNegocioDePrueba(v)
  })
  afterAll(limpiar)

  const quien = (mas: Partial<Actor> = {}): Actor => ({ staffId, verCostos: false, verLiga: false, devolver: true, ...mas })
  /** Aprobado y sin cuenta. */
  const encargo = async (total = 1000, customerId?: string) => {
    const draft = borrador({ ivaTratamiento: 'IVA_8', pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
    const { id } = await crearEncargo(v, alta(customerId ?? (await cliente(v)), { draft }), quien())
    await aprobar(id)
    return id
  }
  const ficha = (id: string) => fichaDe(v, id, quien())
  const abono = async (id: string, importe: number) => {
    const pesos = { amount: D(importe), expectedRemaining: D((await ficha(id)).money!.remaining) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())).money!.movements[0].id
  }
  /** De lo que queda de un cobro (`visto`), regresa una parte. */
  const regresa = (id: string, cobro: string, visto: number, importe: number) => {
    const regreso = { moneyKey: randomUUID(), seenRefundable: D(visto), amount: D(importe), how: 'SAME' as const }
    return regresarDinero(v, id, cobro, regreso, quien())
  }
  /** Uno de $1,000 con un abono de $300 de hace tres días. */
  const conAbono = async (propina = 0) => {
    const id = await encargo()
    const e = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const { id: orderId } = await cuentaDeEncargo(e, {
      total: 1000,
      abonos: [{ importe: 300, cuando: haceDias(3), metodo: 'BANK_TRANSFER', propina }],
    })
    const { id: cobro } = await prisma.payment.findFirstOrThrow({ where: { orderId } })
    return { id, orderId, cobro }
  }
  const version = async (id: string) => (await ficha(id)).version
  const cancela = async (id: string, keep?: number, actor = quien()) =>
    cancelar(
      v,
      id,
      { expectedVersion: await version(id), reason: 'Ya no lo quiere', keep: keep === undefined ? undefined : D(keep) },
      actor,
    )
  const fila = (id: string) =>
    prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: { orders: { orderBy: { orderNumber: 'asc' }, include: { items: true } } },
    })
  const delHistorial = async (id: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action === 'WORK_ORDER_CANCELLED').map(e => e.data)
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }

  /** «Resumen de ventas» de un día de negocio, o de varios. */
  const resumen = async (desde = hoyDeNegocio(ZONA), hasta = desde) =>
    (
      await getSalesSummary(v, {
        startDate: inicioDelDiaDeNegocio(desde, ZONA).toISOString(),
        endDate: finDelDiaDeNegocio(hasta, ZONA).toISOString(),
        timezone: ZONA,
        diaDeNegocio: true,
        includePrepaid: true,
      })
    ).summary
  /** Lo que el barrido cerraría y lo que el vigilante marca, como si la cuenta llevara un día sin moverse. */
  const barridoYVigilante = async () => {
    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '1 day' WHERE "venueId" = ${v}`
    const barrido = (await findPaidButOpenOrders(prisma, { graceMs: 0, limit: 10_000 })).filter(c => c.venueId === v)
    const todos = await prisma.$queryRawUnsafe<CandidatoDelVigilante[]>(buildWatchdogSql().casos)
    return { barrido, vigilante: todos.filter(c => c.venue_id === v) }
  }

  describe('sin un solo cobro', () => {
    it.each([
      // El cobro falló después de abrirla, o el cliente sólo tocó «Pagar» en su liga.
      ['que nadie alcanzó a cobrar', (id: string) => conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)],
      [
        'fiada y deshecha',
        async (id: string) => {
          const fiar = { expectedVersion: await version(id), expectedRemaining: D(1000), dueOn: '2099-03-01' }
          await entregar(v, id, fiar, quien({ fiar: true }))
          await deshacerEntrega(v, id, { expectedVersion: await version(id) }, quien())
        },
      ],
    ])('con una cuenta %s: queda en $0 y no pide el permiso de devolver', async (_caso, abrir) => {
      const id = await encargo()
      await abrir(id)
      const { status, money } = await cancela(id, undefined, quien({ devolver: false }))
      expect(status).toBe('CANCELLED')
      expect(money).toMatchObject({ received: 0, accounts: [{ state: 'VOID', total: 0 }] })
      const { orders } = await fila(id)
      expect(orders).toMatchObject([
        {
          ...{ paymentStatus: 'REFUNDED', status: 'CONFIRMED', payLater: false, total: D(0) },
          items: [{ productName: 'Encargo cancelado', ivaTratamiento: 'IVA_8', total: D(0) }],
        },
      ])
      expect(await delHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1 }])
      expect(await barridoYVigilante()).toEqual({ barrido: [], vigilante: [] })
    })
  })

  describe('con dinero', () => {
    it('sin el permiso de devolver, 403, también si ya se regresó todo', async () => {
      const { id, cobro } = await conAbono()
      const sinPermiso = { statusCode: 403, message: 'Para cancelar un encargo con dinero necesitas el permiso de devolver.' }
      await sinEscribir(() => cancela(id, 300, quien({ devolver: false })), sinPermiso)
      await regresa(id, cobro, 300, 300)
      await sinEscribir(() => cancela(id, 0, quien({ devolver: false })), sinPermiso)
    })

    it('con otra cifra que la que hay en la cuenta, 409 y nada cambia', async () => {
      const { id, cobro } = await conAbono()
      for (const otra of [undefined, 0, 299.99, 300.01, 1000]) await sinEscribir(() => cancela(id, otra), CAMBIO)
      // La ventana decía $300 y mientras tanto se le regresaron $100: eso no sube la versión.
      const abiertaAntes = { expectedVersion: await version(id), reason: 'Ya no lo quiere', keep: D(300) }
      await regresa(id, cobro, 300, 100)
      await sinEscribir(() => cancelar(v, id, abiertaAntes, quien()), CAMBIO)
      expect(await cancela(id, 200)).toMatchObject({ status: 'CANCELLED' })
    })

    it('todo devuelto: la cuenta queda en $0, y no sale como venta ni como deuda ni la toman el barrido y el vigilante', async () => {
      const { id, cobro } = await conAbono()
      await regresa(id, cobro, 300, 300)
      const { version: antes } = await ficha(id)
      const { status, version: ahora, money, cancelReason } = await cancela(id)
      expect([status, ahora, cancelReason]).toEqual(['CANCELLED', antes + 1, 'Ya no lo quiere'])
      expect(money).toMatchObject({ received: 0, accounts: [{ state: 'VOID', total: 0 }] })
      expect((await fila(id)).orders).toMatchObject([
        {
          ...{ paymentStatus: 'REFUNDED', status: 'CONFIRMED', payLater: false },
          items: [{ productName: 'Encargo cancelado', ivaTratamiento: 'IVA_8' }],
        },
      ])
      const { netSales, refunds, orderCount, unpaidOrders } = await resumen(elDia(3), elDia(0))
      expect({ netSales, refunds, orderCount, unpaidOrders }).toEqual({ netSales: 0, refunds: 0, orderCount: 0, unpaidOrders: 0 })
      expect((await getPayLaterAgingReport(v)).summary.total_count).toBe(0)
      expect((await cuentasPorCobrar(v, {})).cuentas).toEqual([])
      expect(await barridoYVigilante()).toEqual({ barrido: [], vigilante: [] })
      expect(await delHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, keep: 0 }])
    })

    it('se quedan $200 de $300: un renglón «Cargo por cancelación», y es venta de hoy', async () => {
      const { id, orderId, cobro } = await conAbono()
      await regresa(id, cobro, 300, 100)
      expect((await cancela(id, 200)).money).toMatchObject({ received: 200, accounts: [{ state: 'PAID', total: 200 }] })
      const { orders, cancelledByStaffId } = await fila(id)
      expect(cancelledByStaffId).toBe(staffId)
      expect(orders).toMatchObject([
        {
          ...{ id: orderId, paymentStatus: 'PAID', status: 'COMPLETED', shiftId: null },
          ...{ subtotal: D(200), discountAmount: D(0), total: D(200), remainingBalance: D(0) },
          items: [{ productName: 'Cargo por cancelación', quantity: 1, unitPrice: D(200), total: D(200), ivaTratamiento: 'IVA_8' }],
        },
      ])
      expect(await resumen()).toMatchObject({ netSales: 200, orderCount: 1 })
      expect(await barridoYVigilante()).toEqual({ barrido: [], vigilante: [] })
      expect(await delHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, keep: 200 }])
      // Nadie la cobró en ese momento: donde no hay turnos tampoco se le cuenta a quien cobró el abono.
      const columna = (await fetchPaymentsForExport(v, undefined, 50)).filter(p => p.type !== 'REFUND').map(p => p.encargo)
      expect(columna).toEqual(['Abono de encargo E-0001'])
    })

    it.each([
      ['el mismo día', 0, { [elDia(0)]: { ventas: 200, yaRecibido: 300, neto: -100, abonos: 0 } }],
      [
        'un día antes',
        1,
        {
          [elDia(1)]: { ventas: 0, yaRecibido: 0, neto: 0, abonos: -100 },
          [elDia(0)]: { ventas: 200, yaRecibido: 200, neto: 0, abonos: 0 },
        },
      ],
    ])('se devuelven $100 %s que se cancela: abonos y neto suman lo que entró, cada día y en la semana', async (_caso, dias, esperado) => {
      const { id, cobro } = await conAbono()
      await regresa(id, cobro, 300, 100)
      await prisma.payment.updateMany({ where: { venueId: v, type: 'REFUND' }, data: dias ? { createdAt: haceDias(dias) } : {} })
      await cancela(id, 200)
      const entro = async (desde: string, hasta: string) => {
        const createdAt = { gte: inicioDelDiaDeNegocio(desde, ZONA), lte: finDelDiaDeNegocio(hasta, ZONA) }
        return Number((await prisma.payment.aggregate({ where: { venueId: v, createdAt }, _sum: { amount: true } }))._sum.amount ?? 0)
      }
      const celda = async (desde: string, hasta: string) => {
        const s = await resumen(desde, hasta)
        expect(s.workOrderPayments! + s.totalCollected).toBe(await entro(desde, hasta))
        return { ventas: s.netSales, yaRecibido: s.workOrderPaymentsApplied, neto: s.totalCollected, abonos: s.workOrderPayments }
      }
      const enCeros = { ventas: 0, yaRecibido: 0, neto: 0, abonos: 0 }
      const porDia: Record<string, typeof enCeros> = { [elDia(3)]: { ...enCeros, abonos: 300 }, ...esperado }
      for (const dia of [3, 2, 1, 0].map(elDia)) expect({ dia, ...(await celda(dia, dia)) }).toEqual({ dia, ...(porDia[dia] ?? enCeros) })
      expect(await celda(elDia(6), elDia(0))).toMatchObject({ ventas: 200 })
      expect(await entro(elDia(6), elDia(0))).toBe(200)
    })

    it('ya pagado completo: la venta no se reescribe', async () => {
      const id = await encargo()
      await abono(id, 400)
      await abono(id, 600)
      const { orders } = await fila(id)
      expect((await cancela(id, 1000)).money).toMatchObject({ received: 1000, remaining: 0 })
      expect(await fila(id)).toMatchObject({ status: 'CANCELLED', orders })
      expect(await delHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, keep: 1000 }])
    })

    it('la principal pagada de $1,000 y un Adicional abierto con $200: se dice $1,200, y sólo se cierra el Adicional', async () => {
      const id = await encargo()
      await abono(id, 1000)
      await conEncargo(v, id, { conCuenta: true }, (tx, e, abierta) =>
        abrirAdicionalEnTx(tx, e, abierta, { monto: D(500), motivo: 'otra piedra', creadaPor: staffId }),
      )
      await abono(id, 200)
      const [principal] = (await fila(id)).orders
      for (const otra of [200, 1000]) await sinEscribir(() => cancela(id, otra), CAMBIO)
      await cancela(id, 1200)
      const { orders } = await fila(id)
      expect(orders[0]).toEqual(principal)
      expect(orders[1]).toMatchObject({
        ...{ orderNumber: 'E-0001-2', paymentStatus: 'PAID', total: D(200) },
        items: [{ productName: 'Cargo por cancelación', total: D(200) }],
      })
      expect(await resumen()).toMatchObject({ netSales: 1200, orderCount: 2 })
    })

    it('esperando en la terminal, 409: ahí pueden estar cobrándolo', async () => {
      const { id, orderId } = await conAbono()
      await prisma.order.update({ where: { id: orderId }, data: { terminalRequestedAt: new Date() } })
      await sinEscribir(() => cancela(id, 300), {
        statusCode: 409,
        code: 'WORK_ORDER_AT_TERMINAL',
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para cancelar.',
      })
    })

    it.each([
      ['quedándose con una parte', 300, 'PAID'],
      ['con todo devuelto', 0, 'REFUNDED'],
    ])('%s, y después llega un cobro de la terminal: se registra y el vigilante abre su caso', async (_caso, keep, paymentStatus) => {
      const { id, orderId, cobro } = await conAbono()
      if (!keep) await regresa(id, cobro, 300, 300)
      await cancela(id, keep)
      expect((await barridoYVigilante()).vigilante).toEqual([])

      const [, , cobraLaTerminal] = COBROS_DE_60.find(([nombre]) => nombre.includes('terminal'))!
      await cobraLaTerminal({ venueId: v, staffId, orderId })
      expect(await fila(id)).toMatchObject({ status: 'CANCELLED', orders: [{ paymentStatus }] })
      expect((await ficha(id)).money).toMatchObject({ received: keep + 60 })
      const { barrido, vigilante } = await barridoYVigilante()
      expect(barrido).toEqual([])
      expect(vigilante).toMatchObject([{ check: 'SOBREPAGO', order_id: orderId, monto: D(60) }])
      await abrirCasosDelVigilante(vigilante)
      expect(await prisma.moneyAnomaly.findMany({ where: { venueId: v } })).toMatchObject([{ category: 'WATCHDOG_OVERPAYMENT' }])
    })

    it.each([
      ['quedándose con el abono', 300, { paymentStatus: 'PAID', subtotal: D(300), tipAmount: D(30), remainingBalance: D(0) }],
      ['devolviendo el abono', 0, { paymentStatus: 'REFUNDED', subtotal: D(0), remainingBalance: D(0) }],
    ])('%s, la propina no cuenta en lo que se queda y no se pierde', async (_caso, keep, cuenta) => {
      const { id, cobro } = await conAbono(30)
      if (!keep) await regresa(id, cobro, 330, 300)
      await sinEscribir(() => cancela(id, keep + 30), CAMBIO)
      await cancela(id, keep)
      expect((await fila(id)).orders).toMatchObject([cuenta])
      const { workOrderPayments, totalCollected } = await resumen(elDia(3), elDia(0))
      expect(workOrderPayments! + totalCollected).toBe(keep + 30)
      expect(await barridoYVigilante()).toEqual({ barrido: [], vigilante: [] })
    })

    it('lo que ya había dado antes de usar Avoqado no cuenta: no está en ninguna cuenta', async () => {
      const id = await encargo()
      await prisma.workOrder.update({ where: { id }, data: { receivedBefore: 400 } })
      await abono(id, 100)
      await sinEscribir(() => cancela(id, 500), CAMBIO)
      expect((await cancela(id, 100)).money).toMatchObject({ receivedBefore: 400, received: 100, accounts: [{ total: 100 }] })
    })

    it.each([true, false])(
      'con vendedor (%s), la venta es suya; sin vendedor, de nadie, aunque la cancele otra persona',
      async conVendedor => {
        const id = await encargo()
        const servedById = conVendedor ? await persona(v) : null
        await prisma.workOrder.update({ where: { id }, data: { sellerStaffId: servedById } })
        await abono(id, 300)
        await cancela(id, 300)
        expect(await fila(id)).toMatchObject({ cancelledByStaffId: staffId, orders: [{ servedById, paymentStatus: 'PAID' }] })
      },
    )

    it('lo cancela la cuenta maestra: no queda persona', async () => {
      const { id } = await conAbono()
      await cancela(id, 300, quien({ staffId: MASTER_ADMIN_PRINCIPAL_ID }))
      expect(await fila(id)).toMatchObject({ status: 'CANCELLED', cancelledByStaffId: null, orders: [{ paymentStatus: 'PAID' }] })
    })
  })

  describe('puntos y sellos', () => {
    let customerId = ''
    beforeEach(async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 1 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
      // Ya traía puntos de otras compras: si se le quitaran de más, se vería.
      customerId = await cliente(v, { loyaltyPoints: 50 })
    })
    const premios = async () => {
      const { loyaltyPoints, totalVisits } = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
      const { _sum } = await prisma.stampEvent.aggregate({ where: { venueId: v, stampCard: { customerId } }, _sum: { quantity: true } })
      return { puntos: loyaltyPoints, visitas: totalVisits, sellos: _sum.quantity ?? 0 }
    }
    const COMO_ESTABA = { puntos: 50, visitas: 0, sellos: 0 }
    /** Con lo que la devolución le quita después, que aquí no lo corre nadie. */
    const regresaConSusPuntos = async (...[id, ...lo]: Parameters<typeof regresa>) => {
      await regresa(id, ...lo)
      const { id: devolucion, orderId } = await prisma.payment.findFirstOrThrow({
        where: { venueId: v, type: 'REFUND' },
        orderBy: { createdAt: 'desc' },
      })
      await quitarPuntosPorReembolso(v, devolucion)
      await reverseStampForOrder(v, orderId!)
    }

    it.each([
      ['un solo abono', [700]],
      ['varios abonos', [400, 200, 100]],
    ])('con %s y quedándose con una parte no da ninguno, ni los quita lo que se regrese después', async (_caso, importes) => {
      const id = await encargo(1000, customerId)
      const cobros: string[] = []
      for (const importe of importes) cobros.push(await abono(id, importe))
      await regresaConSusPuntos(id, cobros[0], importes[0], 300)
      await cancela(id, 400)
      expect(await premios()).toEqual(COMO_ESTABA)
      expect((await fila(id)).orders).toMatchObject([{ paymentStatus: 'PAID', loyaltyEligibleAt: null }])
      await regresaConSusPuntos(id, cobros[0], importes[0] - 300, 100)
      expect(await premios()).toEqual(COMO_ESTABA)
    })

    it('devolviendo todo tampoco', async () => {
      const id = await encargo(1000, customerId)
      const cobros = [await abono(id, 400), await abono(id, 300)]
      await regresaConSusPuntos(id, cobros[0], 400, 400)
      await regresaConSusPuntos(id, cobros[1], 300, 300)
      await cancela(id)
      expect(await premios()).toEqual(COMO_ESTABA)
    })

    it('si ya era una venta pagada, conserva sólo los puntos de lo que se queda el negocio', async () => {
      const id = await encargo(1000, customerId)
      const cobros = [await abono(id, 400), await abono(id, 600)]
      expect(await premios()).toEqual({ puntos: 1050, visitas: 1, sellos: 1 })
      await regresaConSusPuntos(id, cobros[1], 600, 600)
      await regresaConSusPuntos(id, cobros[0], 400, 200)
      await cancela(id, 200)
      expect(await premios()).toMatchObject({ puntos: 250, sellos: 0 })
    })

    /** «Agregar cliente» a una venta ya cobrada. */
    const agregarlo = {
      'el punto de venta': (_orderId: string, cobro: string) => attachCustomerToPayment(v, cobro, customerId, staffId),
      'la terminal': (orderId: string) => addCustomerToOrder(v, orderId, customerId, staffId, { otorgarLealtad: true }),
      'el asistente': (orderId: string) => {
        const actor = { staffId, canAssignHistorical: true, canAttachAtReceipt: true }
        return attachCustomerToOrder(v, orderId, customerId, staffId, { actor, sinReemplazar: true })
      },
    }
    const POR_DONDE = Object.entries(agregarlo)

    it.each(POR_DONDE)('cancelada con cargo, volver a ponerle su cliente desde %s no le da nada', async (_por, agrega) => {
      const id = await encargo(1000, customerId)
      const cobro = await abono(id, 300)
      await regresaConSusPuntos(id, cobro, 300, 100)
      await cancela(id, 200)
      const [{ id: orderId }] = (await fila(id)).orders
      expect(await agrega(orderId, cobro)).toMatchObject({ loyalty: null })
      expect(await premios()).toEqual(COMO_ESTABA)
      // Sin esa fecha, el barrido de la lealtad tampoco la toma.
      expect((await fila(id)).orders).toMatchObject([{ loyaltyEligibleAt: null }])
    })

    it.each(POR_DONDE)('perdonada, si sus puntos no salieron se completan desde %s, como hoy', async (_por, agrega) => {
      const prendida = (si: boolean) => prisma.loyaltyConfig.update({ where: { venueId: v }, data: { active: si, stampsEnabled: si } })
      const id = await encargo(1000, customerId)
      const cobro = await abono(id, 300)
      await prendida(false)
      await perdonar(v, id, { expectedVersion: await version(id), amount: D(700), reason: 'x' }, quien())
      await prendida(true)
      const [{ id: orderId, tags }] = (await fila(id)).orders
      expect(tags).toEqual([CERRADA_SIN_COBRO])
      expect(await agrega(orderId, cobro)).toMatchObject({ loyalty: { stamped: true } })
      expect(await premios()).toEqual({ puntos: 350, visitas: 1, sellos: 1 })
    })

    it.each([
      ['la cancelada con cargo', {}, 'NOT_APPLICABLE'],
      ['la perdonada, que lleva la misma etiqueta y su fecha', { loyaltyEligibleAt: new Date() }, 'ELIGIBLE'],
      ['la de una llegada deshecha', { tags: ['llegada-deshecha'] }, 'ELIGIBLE'],
      ['una venta sin etiquetas', { tags: [] }, 'ELIGIBLE'],
    ])('qué contesta la regla: %s', async (_cual, data, decision) => {
      const id = await encargo(1000, customerId)
      await abono(id, 300)
      await cancela(id, 300)
      const [{ id: orderId }] = (await fila(id)).orders
      await prisma.order.update({ where: { id: orderId }, data })
      expect(await previewSaleStamp({ venueId: v, orderId, customerId })).toMatchObject({ decision })
    })
  })

  describe('a la vez', () => {
    const falla = (p: Promise<unknown>) => p.then(() => 'hecho').catch(e => e.code)
    const pagos = () => prisma.payment.count({ where: { venueId: v } })
    const pedir = (importe: number) => ({
      ...{ moneyKey: randomUUID(), method: 'BANK_TRANSFER' as const },
      ...{ amount: D(importe), expectedRemaining: D(1000) },
    })

    it('la cancelan y llega un abono: el abono espera y se rechaza, sin abrir otra cuenta', async () => {
      const id = await encargo()
      const expectedVersion = await version(id)
      const quedan = await cruzar(
        prisma,
        () => falla(cancelar(v, id, { expectedVersion, reason: 'x' }, quien())),
        () => falla(abonar(v, id, pedir(300), quien())),
        /"WorkOrder"/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_CLOSED'])
      expect([await pagos(), (await fila(id)).orders]).toEqual([0, []])
    })

    it('se cancela entre abrir la cuenta y cobrar: el abono se rechaza y la cuenta queda en $0', async () => {
      const id = await encargo()
      const expectedVersion = await version(id)
      const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const abrir = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
        const abierta = await original(...a)
        await cancelar(v, id, { expectedVersion, reason: 'x' }, quien())
        return abierta
      }) as never)
      expect(await falla(abonar(v, id, pedir(300), quien()))).toBe('WORK_ORDER_CHANGED')
      abrir.mockRestore()
      expect(await pagos()).toBe(0)
      expect(await fila(id)).toMatchObject({ status: 'CANCELLED', orders: [{ paymentStatus: 'REFUNDED', total: D(0) }] })
    })

    it('el abono va primero: cancelar espera y ve otra cifra', async () => {
      const { id, orderId } = await conAbono()
      const expectedVersion = await version(id)
      const pesos = { orderId, amount: '200', tipAmount: '0', taxAmount: '0', discountAmount: '0' }
      const quedan = await cruzar(
        prisma,
        () => falla(createManualPayment(v, staffId, { ...pesos, method: 'BANK_TRANSFER', source: 'OTHER' })),
        () => falla(cancelar(v, id, { expectedVersion, reason: 'x', keep: D(300) }, quien())),
        /WITH RECURSIVE/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_CHANGED'])
      expect(await fila(id)).toMatchObject({ status: 'ACCEPTED', orders: [{ paymentStatus: 'PARTIAL' }] })
    })

    it('lo cancelan dos personas: una sola vez', async () => {
      const { id } = await conAbono()
      const pedido = { expectedVersion: await version(id), reason: 'x', keep: D(300) }
      const quedan = await cruzar(
        prisma,
        () => falla(cancelar(v, id, pedido, quien())),
        () => falla(cancelar(v, id, pedido, quien())),
        /WITH RECURSIVE/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_CHANGED'])
      expect(await delHistorial(id)).toHaveLength(1)
    })

    it.each([true, false])(
      'el cliente aprueba un cambio desde su liga (cancelar primero: %s): gana el que llegó antes',
      async cancelaPrimero => {
        const { id } = await conAbono()
        const draft = borrador({ ivaTratamiento: 'IVA_8', pieces: [pieza({ lines: [{ concept: 'Otro', quantity: 1, unitPrice: 1200 }] })] })
        await guardarBorrador(v, id, { expectedVersion: await version(id), draft }, quien())
        await mandar(id)
        const { publicToken, version: expectedVersion } = await fila(id)
        const cancelarlo = () => falla(cancelar(v, id, { expectedVersion, reason: 'x', keep: D(300) }, quien()))
        const aprobarlo = () => falla(aprobarPorLiga(publicToken, { quoteNumber: 2, name: 'Cliente Prueba' }, { ip: '203.0.113.7' }))
        const [primero, segundo] = cancelaPrimero ? [cancelarlo, aprobarlo] : [aprobarlo, cancelarlo]
        const quedan = await cruzar(prisma, primero, segundo, /WITH RECURSIVE/)
        const aprobadas = await prisma.workOrderQuote.count({ where: { workOrderId: id, acceptedAt: { not: null } } })
        const cancelado = { status: 'CANCELLED', orders: [{ paymentStatus: 'PAID', total: D(300) }] }
        const aprobado = { status: 'ACCEPTED', orders: [{ paymentStatus: 'PARTIAL' }] }
        expect(quedan).toEqual(['hecho', cancelaPrimero ? 'WORK_ORDER_CLOSED' : 'WORK_ORDER_CHANGED'])
        expect(await fila(id)).toMatchObject(cancelaPrimero ? cancelado : aprobado)
        expect(aprobadas).toBe(cancelaPrimero ? 1 : 2)
      },
    )
  })
})
