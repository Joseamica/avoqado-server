import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getCustomerById, getCustomers, settleCustomerBalance } from '@/services/dashboard/customer.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { getPayLaterAgingReport } from '@/services/dashboard/reports.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { leerAjustes } from '@/services/workOrders/ajustes.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import type { Actor } from '@/services/workOrders/candado'
import { regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { deshacerEntrega, entregar, perdonar } from '@/services/workOrders/entregar.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { moverPieza } from '@/services/workOrders/tablero.service'
import { fichaDe } from '@/services/workOrders/vista'
import { diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, cuentaDeEncargo, escenarioDeEncargos, pieza, reloj } from '../../__helpers__/encargos'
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
const DIA = 24 * 60 * 60_000
/** Al mediodía: de madrugada el día de negocio y el del calendario no son el mismo, y cada reporte usa el suyo. */
const haceDias = (n: number) =>
  new Date(+inicioDelDiaDeNegocio(diaDeNegocioDe(new Date(Date.now() - n * DIA), ZONA), ZONA) + 8 * 60 * 60_000)
const EL_1_DE_MARZO = '2099-03-01'

/** Encargos, bloque 1a-3a, tarea 6: entregar, también debiendo; deshacerlo; y perdonar lo que falta. */
describe('Encargos: entregar y perdonar', () => {
  const { sucursal, persona, cliente, ajustar, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(() => limpiarNegocioDePrueba(v))
  afterAll(limpiar)

  const quien = (mas: Partial<Actor> = {}): Actor => ({ staffId, verCostos: false, verLiga: false, fiar: true, ...mas })
  const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
  /** Aprobado y sin cuenta. */
  const encargo = async (total = 1000, customerId?: string, mas: Parameters<typeof borrador>[0] = {}) => {
    const draft = { ...precio(total), ...mas }
    const { id } = await crearEncargo(v, alta(customerId ?? (await cliente(v)), { draft }), quien())
    await aprobar(id)
    return id
  }
  const abono = async (id: string, importe: number, falta: number) => {
    const pesos = { amount: D(importe), expectedRemaining: D(falta) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())).money!.movements[0].id
  }
  /** Con su cuenta abierta hace `dias`, por lo que falte después de un abono. */
  const abonado = async (dias: number, importe = 300, total = 1000, customerId?: string, mas: Parameters<typeof borrador>[0] = {}) => {
    const id = await encargo(total, customerId, mas)
    const e = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const { id: orderId } = await cuentaDeEncargo(e, {
      total,
      abonos: [{ importe, cuando: haceDias(dias), metodo: 'BANK_TRANSFER' }],
    })
    return { id, orderId }
  }
  const ficha = (id: string) => fichaDe(v, id, quien())
  const fila = (id: string) =>
    prisma.workOrder.findUniqueOrThrow({ where: { id }, include: { orders: { orderBy: { orderNumber: 'asc' } } } })
  const version = async (id: string) => (await ficha(id)).version
  const entrega = async (id: string, falta: number, dueOn?: string, actor = quien()) =>
    entregar(v, id, { expectedVersion: await version(id), expectedRemaining: D(falta), dueOn }, actor)
  const deshacer = async (id: string) => deshacerEntrega(v, id, { expectedVersion: await version(id) }, quien())
  const perdona = async (id: string, amount: number, reason = 'Cliente de siempre') =>
    perdonar(v, id, { expectedVersion: await version(id), amount: D(amount), reason }, quien())
  const delHistorial = async (id: string, action: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action === action).map(e => e.data)
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }
  const CERRADO = { statusCode: 409, code: 'WORK_ORDER_CLOSED' }

  /** Los renglones del reporte del panel, con su rango. */
  const enElPanel = async () =>
    Object.entries((await getPayLaterAgingReport(v)).orders).flatMap(([rango, filas]) => filas.map(f => ({ rango, ...f })))
  /** Una venta fiada sin encargo. */
  const porCobrar = (customerId: string, saldo: number, createdAt = new Date()) =>
    prisma.order.create({
      data: {
        ...{ subtotal: saldo, taxAmount: 0, total: saldo, remainingBalance: saldo },
        venueId: v,
        orderNumber: `N-${randomUUID()}`,
        payLater: true,
        status: 'CONFIRMED',
        createdAt,
        orderCustomers: { create: { customerId, isPrimary: true } },
      },
    })
  const esperandoEnLaTerminal = (orderId: string) =>
    prisma.order.update({ where: { id: orderId }, data: { terminalRequestedAt: new Date() } })
  /** Un cambio de precio sin aprobar. */
  const cambiar = async (id: string, total: number) =>
    guardarBorrador(v, id, { expectedVersion: await version(id), draft: precio(total) }, quien())

  describe('entregar', () => {
    it('pagado: queda entregado con fecha y quién; su cuenta no cambia', async () => {
      const id = await encargo()
      await abono(id, 1000, 1000)
      const antes = await fila(id)
      const { status, money } = await entrega(id, 0, undefined, quien({ fiar: false }))
      expect(status).toBe('DELIVERED')
      expect(money).toMatchObject({ received: 1000, remaining: 0 })
      const despues = await fila(id)
      expect(despues).toMatchObject({ deliveredByStaffId: staffId, creditDueOn: null, version: antes.version + 1 })
      expect(Math.abs(+despues.deliveredAt! - Date.now())).toBeLessThan(60_000)
      expect(despues.orders).toEqual(antes.orders)
      expect(await delHistorial(id, 'WORK_ORDER_DELIVERED')).toEqual([{ folio: 'E-0001', quoteNumber: 1 }])
    })

    it.each([
      ['de $0', 0, null],
      ['cubierto por lo que ya se había recibido', 1000, 1000],
    ])('%s: se entrega sin cuenta', async (_caso, total, receivedBefore) => {
      const id = await encargo(total)
      if (receivedBefore) await prisma.workOrder.update({ where: { id }, data: { receivedBefore } })
      await entrega(id, 0, undefined, quien({ fiar: false }))
      expect(await fila(id)).toMatchObject({ status: 'DELIVERED', orders: [] })
    })

    it('la cuenta maestra entrega sin dejar persona', async () => {
      const id = await encargo(0)
      await entrega(id, 0, undefined, quien({ staffId: MASTER_ADMIN_PRINCIPAL_ID }))
      expect(await fila(id)).toMatchObject({ status: 'DELIVERED', deliveredByStaffId: null })
    })

    it('todavía no está aprobado, 409', async () => {
      const { id } = await crearEncargo(v, alta(await cliente(v), { draft: precio(1000) }), quien())
      await sinEscribir(() => entrega(id, 0), { statusCode: 409, message: 'Este encargo todavía no está aprobado: no se puede entregar.' })
    })

    it('ya entregado o cancelado, 409', async () => {
      const [id, cancelado] = [await encargo(0), await encargo(0)]
      await entrega(id, 0)
      await prisma.workOrder.update({ where: { id: cancelado }, data: { status: 'CANCELLED' } })
      for (const otro of [id, cancelado]) await sinEscribir(() => entrega(otro, 0), CERRADO)
    })

    it('alguien lo cambió mientras tanto, 409', async () => {
      const id = await encargo(0)
      const vieja = (await version(id)) - 1
      await sinEscribir(() => entregar(v, id, { expectedVersion: vieja, expectedRemaining: D(0) }, quien()), CAMBIO)
    })

    it.each([
      ['guardado sin mandar', async () => undefined],
      ['ya mandado al cliente', (id: string) => mandar(id)],
    ])('con un cambio %s, 409', async (_caso, luego) => {
      const id = await encargo()
      await abono(id, 1000, 1000)
      await cambiar(id, 1200)
      await luego(id)
      const falta = { statusCode: 409, code: 'WORK_ORDER_CHANGE_PENDING', message: 'Falta que apruebe el cambio.' }
      await sinEscribir(() => entrega(id, 0), falta)
    })

    it('esperando en la terminal, 409', async () => {
      const { id, orderId } = await abonado(1)
      await esperandoEnLaTerminal(orderId)
      await sinEscribir(() => entrega(id, 700, EL_1_DE_MARZO), {
        statusCode: 409,
        code: 'WORK_ORDER_AT_TERMINAL',
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para entregar.',
      })
    })
  })

  describe('entregar debiendo', () => {
    it('sin su permiso, 403; sin el día, o con uno que ya pasó, 400', async () => {
      const { id } = await abonado(1)
      await sinEscribir(() => entrega(id, 700, EL_1_DE_MARZO, quien({ fiar: false })), {
        statusCode: 403,
        message: 'No tienes permiso para entregar debiendo. Cobra los $700.00 que faltan o pídeselo a quien sí puede.',
      })
      const mal = { statusCode: 400, code: 'WORK_ORDER_DUE_ON' }
      await sinEscribir(() => entrega(id, 700), { ...mal, message: 'Escoge qué día te lo paga.' })
      await sinEscribir(() => entrega(id, 700, '2026-01-15'), { ...mal, message: 'Ese día ya pasó. Escoge hoy o uno después.' })
    })

    it.each([
      ['America/Tijuana', '2026-12-30T07:30:00.000Z', '2026-12-29', '2026-12-28'], // 23:30 allá; en México ya es día 30
      ['America/Cancun', '2026-12-30T05:30:00.000Z', '2026-12-30', '2026-12-29'], // 00:30 allá; en México sigue siendo día 29
    ])('«hoy» es el de su sucursal, también cerca de la medianoche: %s', async (zona, ahora, hoy, ayer) => {
      await prisma.venue.update({ where: { id: v }, data: { timezone: zona } })
      const id = await encargo()
      reloj(ahora)
      try {
        await sinEscribir(() => entrega(id, 1000, ayer), { statusCode: 400, message: 'Ese día ya pasó. Escoge hoy o uno después.' })
        await entrega(id, 1000, hoy)
      } finally {
        jest.useRealTimers()
      }
      expect(await fila(id)).toMatchObject({ status: 'DELIVERED', creditDueOn: new Date(`${hoy}T00:00:00.000Z`) })
    })

    it('sale en «Cuentas por cobrar» del panel y de la terminal, con los días contados desde la entrega', async () => {
      const { id, orderId } = await abonado(70)
      expect([await enElPanel(), (await cuentasPorCobrar(v, {})).cuentas]).toEqual([[], []])
      const { version: antes } = await ficha(id)
      const { status, money, version: ahora } = await entrega(id, 700, EL_1_DE_MARZO)
      expect([status, money!.remaining, ahora]).toEqual(['DELIVERED', 700, antes + 1])
      const guardado = await fila(id)
      expect(guardado).toMatchObject({ creditDueOn: new Date(`${EL_1_DE_MARZO}T00:00:00.000Z`), deliveredByStaffId: staffId })
      expect(guardado.orders).toMatchObject([{ payLater: true, paymentStatus: 'PARTIAL', createdAt: haceDias(70) }])
      expect(await delHistorial(id, 'WORK_ORDER_DELIVERED')).toEqual([
        { folio: 'E-0001', quoteNumber: 1, amount: 700, dueOn: EL_1_DE_MARZO },
      ])

      const suyo = { workOrderId: id, folio: 'E-0001', orderNumber: 'E-0001', dueOn: EL_1_DE_MARZO, remainingBalance: 700 }
      expect(await enElPanel()).toMatchObject([{ id: orderId, rango: 'aging_0_30', daysOld: 0, createdAt: haceDias(70), ...suyo }])
      const deliveredAt = haceDias(40)
      await prisma.workOrder.update({ where: { id }, data: { deliveredAt } })
      expect(await enElPanel()).toMatchObject([{ rango: 'aging_31_60', daysOld: expect.any(Number), ...suyo }])
      expect([39, 40]).toContain((await enElPanel())[0].daysOld)
      expect((await getPayLaterAgingReport(v)).summary).toMatchObject({ aging_31_60_count: 1, aging_31_60_total: 700, total_count: 1 })
      const { cuentas } = await cuentasPorCobrar(v, {})
      expect(cuentas).toMatchObject([{ id: orderId, orderNumber: 'E-0001', saldoCents: 70000, createdAt: deliveredAt }])
    })

    it('en el panel, primero la que se debe desde hace más, por la fecha que enseña', async () => {
      const { id, orderId } = await abonado(70)
      await entrega(id, 700, EL_1_DE_MARZO)
      const normales = [await porCobrar(await cliente(v), 100, haceDias(5)), await porCobrar(await cliente(v), 100, haceDias(20))]
      expect((await enElPanel()).map(o => o.id)).toEqual([normales[1].id, normales[0].id, orderId])
    })

    it('una cuenta normal por cobrar sale como siempre, sin nada de encargos', async () => {
      const customerId = await cliente(v)
      const importes = { subtotal: 100, taxAmount: 0, total: 100, remainingBalance: 100 }
      const normal = await prisma.order.create({
        data: {
          ...importes,
          venueId: v,
          orderNumber: 'N-1',
          payLater: true,
          status: 'CONFIRMED',
          createdAt: haceDias(70),
          orderCustomers: { create: { customerId, isPrimary: true } },
        },
      })
      const [{ rango, ...suya }] = await enElPanel()
      expect(suya).toEqual({
        id: normal.id,
        orderNumber: 'N-1',
        total: 100,
        paidAmount: 0,
        remainingBalance: 100,
        daysOld: expect.any(Number),
        createdAt: haceDias(70),
        tableName: null,
        customerId,
        customer: { name: 'Cliente Prueba', phone: null },
      })
      expect([rango, [69, 70].includes(suya.daysOld)]).toEqual(['aging_61_90', true])
      expect((await cuentasPorCobrar(v, {})).cuentas).toMatchObject([{ id: normal.id, createdAt: haceDias(70) }])
    })

    it('sin un solo abono: abre la cuenta y la fía', async () => {
      const id = await encargo()
      const { money } = await entrega(id, 1000, EL_1_DE_MARZO)
      expect(money).toMatchObject({ received: 0, remaining: 1000 })
      const { orders } = await fila(id)
      expect(orders).toMatchObject([{ orderNumber: 'E-0001', payLater: true, paymentStatus: 'PENDING', createdById: staffId }])
      expect(await enElPanel()).toMatchObject([{ workOrderId: id, remainingBalance: 1000, daysOld: 0 }])
      await abono(id, 1000, 1000)
      expect(await fila(id)).toMatchObject({ status: 'DELIVERED', orders: [{ paymentStatus: 'PAID' }] })
      expect(await enElPanel()).toEqual([])
    })

    it('autorizaron fiar $700 y ya son $900: 409', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      const expectedVersion = await version(id)
      const regreso = { moneyKey: randomUUID(), seenRefundable: D(300), amount: D(200), how: 'SAME' as const }
      await regresarDinero(v, id, cobro, regreso, quien())
      const pedido = { expectedVersion, expectedRemaining: D(700), dueOn: EL_1_DE_MARZO }
      await sinEscribir(() => entregar(v, id, pedido, quien()), CAMBIO)
    })

    it('pagó todo mientras tanto: se entrega pagado, sin permiso de fiar, y el día se ignora', async () => {
      const id = await encargo()
      await abono(id, 1000, 1000)
      await entrega(id, 700, '2026-01-15', quien({ fiar: false }))
      expect(await fila(id)).toMatchObject({ status: 'DELIVERED', creditDueOn: null, orders: [{ payLater: false, paymentStatus: 'PAID' }] })
      expect(await delHistorial(id, 'WORK_ORDER_DELIVERED')).toEqual([{ folio: 'E-0001', quoteNumber: 1 }])
    })

    it.each([
      [
        'fía',
        (id: string, vista: number) =>
          entregar(v, id, { expectedVersion: vista, expectedRemaining: D(700), dueOn: EL_1_DE_MARZO }, quien()),
      ],
      ['perdona', (id: string, vista: number) => perdonar(v, id, { expectedVersion: vista, amount: D(700), reason: 'x' }, quien())],
    ])('le cobran una parte en ese momento: no se %s más de lo que debe', async (_que, hacer) => {
      const { id, orderId } = await abonado(1)
      const expectedVersion = await version(id)
      // Por «Pago manual», que cobra en su primera transacción: `abonar` abre antes la cuenta en otra.
      const pesos = { orderId, amount: '200', tipAmount: '0', taxAmount: '0', discountAmount: '0' }
      const cobrar = () => createManualPayment(v, staffId, { ...pesos, method: 'BANK_TRANSFER', source: 'OTHER' })
      const [cobrada, tarde] = await cruzar(
        prisma,
        () => cobrar().then(() => 'cobrada'),
        () => hacer(id, expectedVersion).catch(e => e.code),
        /WITH RECURSIVE/,
      )
      expect([cobrada, tarde]).toEqual(['cobrada', 'WORK_ORDER_CHANGED'])
      expect(await fila(id)).toMatchObject({ status: 'ACCEPTED', orders: [{ payLater: false, paymentStatus: 'PARTIAL' }] })
    })

    it('un Adicional que nace ya entregado se debe desde que nació, con su día', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      await entrega(id, 0)
      await prisma.workOrder.update({ where: { id }, data: { deliveredAt: haceDias(40) } })
      await regresarDinero(v, id, cobro, { moneyKey: randomUUID(), seenRefundable: D(1000), amount: D(400), how: 'SAME' as const }, quien())
      const { id: devolucion } = await prisma.payment.findFirstOrThrow({ where: { order: { workOrderId: id }, type: 'REFUND' } })
      await todaviaLoDebe(v, id, devolucion, { expectedVersion: await version(id), dueOn: EL_1_DE_MARZO }, quien())
      const suyo = { workOrderId: id, folio: 'E-0001', orderNumber: 'E-0001-2', dueOn: EL_1_DE_MARZO }
      expect(await enElPanel()).toMatchObject([{ rango: 'aging_0_30', daysOld: 0, remainingBalance: 400, ...suyo }])
      const [{ createdAt }] = (await cuentasPorCobrar(v, {})).cuentas
      expect(createdAt).toEqual((await fila(id)).orders[1].createdAt)
    })

    it('con la función apagada, `hasLive` sigue en sí mientras uno entregado deba', async () => {
      const vivos = async () => (await leerAjustes(v, { verCostos: false })).hasLive
      const id = await encargo()
      await ajustar(v, { enabled: false })
      await entrega(id, 1000, EL_1_DE_MARZO)
      expect(await vivos()).toBe(true)
      await abono(id, 1000, 1000)
      expect(await vivos()).toBe(false)
    })
  })

  describe('deshacer la entrega', () => {
    it('vuelve a su etapa, sin día de pago, y deja de salir por cobrar', async () => {
      const id = await encargo()
      await ajustar(v, { stages: [{ name: 'Por empezar' }, { name: 'Pulido' }] })
      const { id: pulido } = await prisma.workOrderStage.findFirstOrThrow({ where: { venueId: v, name: 'Pulido' } })
      const { items } = await ficha(id)
      await moverPieza(v, id, items[0].id, pulido, quien())
      await abono(id, 300, 1000)
      const antes = await ficha(id)
      await entrega(id, 700, EL_1_DE_MARZO)
      expect(await enElPanel()).toHaveLength(1)

      const despues = await deshacer(id)
      expect(despues).toMatchObject({ status: 'ACCEPTED', version: antes.version + 2, items: antes.items, money: antes.money! })
      expect(await fila(id)).toMatchObject({
        ...{ deliveredAt: null, deliveredByStaffId: null, creditDueOn: null },
        orders: [{ payLater: false, paymentStatus: 'PARTIAL' }],
      })
      expect(await enElPanel()).toEqual([])
      expect((await prisma.workOrderItem.findUniqueOrThrow({ where: { id: items[0].id } })).stageId).toBe(pulido)
      expect(await delHistorial(id, 'WORK_ORDER_DELIVERY_UNDONE')).toEqual([{ folio: 'E-0001', quoteNumber: 1 }])
      // Y se puede volver a entregar.
      await entrega(id, 700, EL_1_DE_MARZO)
      expect(await enElPanel()).toHaveLength(1)
    })

    it('si mientras tanto la pagaron, sigue pagada', async () => {
      const id = await encargo()
      await entrega(id, 1000, EL_1_DE_MARZO)
      await abono(id, 1000, 1000)
      const { orders } = await fila(id)
      expect(await deshacer(id)).toMatchObject({ status: 'ACCEPTED', money: { received: 1000, remaining: 0 } })
      expect((await fila(id)).orders).toEqual(orders)
    })

    it('con la principal pagada y un Adicional que se debe: el Adicional deja de salir por cobrar y la venta no cambia', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      await entrega(id, 0)
      await regresarDinero(v, id, cobro, { moneyKey: randomUUID(), seenRefundable: D(1000), amount: D(400), how: 'SAME' as const }, quien())
      const { id: devolucion } = await prisma.payment.findFirstOrThrow({ where: { order: { workOrderId: id }, type: 'REFUND' } })
      await todaviaLoDebe(v, id, devolucion, { expectedVersion: await version(id), dueOn: EL_1_DE_MARZO }, quien())
      const [principal] = (await fila(id)).orders
      expect(await enElPanel()).toMatchObject([{ orderNumber: 'E-0001-2', remainingBalance: 400 }])

      expect(await deshacer(id)).toMatchObject({ status: 'ACCEPTED', money: { received: 600, remaining: 400 } })
      expect(await enElPanel()).toEqual([])
      const { creditDueOn, orders } = await fila(id)
      expect([creditDueOn, orders[0]]).toEqual([null, principal])
      expect(orders[1]).toMatchObject({ orderNumber: 'E-0001-2', payLater: false, paymentStatus: 'PENDING' })
    })

    it('la deshacen dos personas a la vez: una sola vez', async () => {
      const { id } = await abonado(1)
      await entrega(id, 700, EL_1_DE_MARZO)
      const pedido = { expectedVersion: await version(id) }
      const [una, otra] = await cruzar(
        prisma,
        () => deshacerEntrega(v, id, pedido, quien()).then(f => f.status),
        () => deshacerEntrega(v, id, pedido, quien()).catch(e => e.code),
        /WITH RECURSIVE/,
      )
      expect([una, otra]).toEqual(['ACCEPTED', 'WORK_ORDER_CHANGED'])
      expect(await delHistorial(id, 'WORK_ORDER_DELIVERY_UNDONE')).toHaveLength(1)
    })

    it('lo que no está entregado no se deshace', async () => {
      const [id, cancelado] = [await encargo(), await encargo()]
      await prisma.workOrder.update({ where: { id: cancelado }, data: { status: 'CANCELLED' } })
      await sinEscribir(() => deshacer(id), { statusCode: 409, message: 'Este encargo no está entregado.' })
      await sinEscribir(() => deshacer(cancelado), CERRADO)
    })
  })

  describe('perdonar', () => {
    const resumen = async (dia: string) =>
      (
        await getSalesSummary(v, {
          startDate: inicioDelDiaDeNegocio(dia, ZONA).toISOString(),
          endDate: finDelDiaDeNegocio(dia, ZONA).toISOString(),
          timezone: ZONA,
          diaDeNegocio: true,
          includePrepaid: true,
        })
      ).summary
    const perdonados = (orderId: string) => prisma.orderDiscount.findMany({ where: { orderId } })

    it('$300 de $1,000 con dos abonos: descuento, venta de hoy por $700, puntos y un sello', async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 1 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
      const customerId = await cliente(v)
      const premios = async () => {
        const { loyaltyPoints, totalVisits } = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
        const { _sum } = await prisma.stampEvent.aggregate({ where: { venueId: v, stampCard: { customerId } }, _sum: { quantity: true } })
        return { puntos: loyaltyPoints, visitas: totalVisits, sellos: _sum.quantity ?? 0 }
      }
      const id = await encargo(1000, customerId)
      await abono(id, 400, 1000)
      await abono(id, 300, 600)
      const antes = await fila(id)
      const renglones = await prisma.orderItem.findMany({ where: { orderId: antes.orders[0].id } })
      expect(await premios()).toEqual({ puntos: 0, visitas: 0, sellos: 0 })

      const { money, version: ahora } = await perdona(id, 300)
      expect(ahora).toBe(antes.version + 1)
      expect(money).toMatchObject({ received: 700, remaining: 0, accounts: [{ state: 'PAID', total: 700 }] })
      const { status, orders } = await fila(id)
      expect(status).toBe('ACCEPTED')
      expect(orders).toMatchObject([{ paymentStatus: 'PAID', status: 'COMPLETED', shiftId: null, loyaltyStaffId: staffId }])
      expect([orders[0].subtotal, orders[0].discountAmount, orders[0].total, orders[0].paidAmount].map(Number)).toEqual([
        1000, 300, 700, 700,
      ])

      const suya = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: v, staffId } })
      expect(await perdonados(orders[0].id)).toMatchObject([{ name: 'Saldo perdonado', reason: 'Saldo perdonado', appliedById: suya.id }])
      const { rows } = await listarDescuentosAplicados(v)
      expect(rows).toHaveLength(1)
      const cara = ({ productName, quantity, unitPrice, total, ivaTratamiento, sequence }: (typeof renglones)[number]) => ({
        ...{ productName, quantity, ivaTratamiento, sequence },
        ...{ unitPrice: Number(unitPrice), total: Number(total) },
      })
      expect((await prisma.orderItem.findMany({ where: { orderId: orders[0].id } })).map(cara)).toEqual(renglones.map(cara))

      const hoy = await resumen(hoyDeNegocio(ZONA))
      expect([hoy.netSales, hoy.totalCollected, hoy.workOrderPayments]).toEqual([700, 700, 0])
      expect(await premios()).toEqual({ puntos: 700, visitas: 1, sellos: 1 })
      // La razón que escribió la persona queda en el historial, no en el descuento.
      expect(await delHistorial(id, 'WORK_ORDER_FORGIVEN')).toEqual([
        { folio: 'E-0001', quoteNumber: 1, amount: 300, reason: 'Cliente de siempre' },
      ])
      // Y ya se puede entregar sin fiar nada.
      expect(await entrega(id, 0, undefined, quien({ fiar: false }))).toMatchObject({ status: 'DELIVERED' })
    })

    it('ya entregado debiendo: sale de «Cuentas por cobrar» y sigue entregado', async () => {
      const { id } = await abonado(1)
      await entrega(id, 700, EL_1_DE_MARZO)
      expect(await perdona(id, 700)).toMatchObject({ status: 'DELIVERED', money: { received: 300, remaining: 0 } })
      expect([await enElPanel(), (await cuentasPorCobrar(v, {})).cuentas]).toEqual([[], []])
    })

    it('sin un solo abono: su cuenta nace y se cierra en $0, sin dar premios', async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 1 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
      const id = await encargo()
      expect(await perdona(id, 1000)).toMatchObject({ money: { received: 0, remaining: 0 } })
      const { orders } = await fila(id)
      expect(orders).toMatchObject([{ orderNumber: 'E-0001', paymentStatus: 'PAID' }])
      expect(Number(orders[0].total)).toBe(0)
      expect(await prisma.stampEvent.count({ where: { venueId: v } })).toBe(0)
      expect((await resumen(hoyDeNegocio(ZONA))).netSales).toBe(0)
    })

    it('con la principal ya pagada y un Adicional abierto, sólo cierra el Adicional', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      const regreso = { moneyKey: randomUUID(), seenRefundable: D(1000), amount: D(400), how: 'SAME' as const }
      await regresarDinero(v, id, cobro, regreso, quien())
      const { id: devolucion } = await prisma.payment.findFirstOrThrow({ where: { order: { workOrderId: id }, type: 'REFUND' } })
      await todaviaLoDebe(v, id, devolucion, { expectedVersion: await version(id) }, quien())
      const [principal] = (await fila(id)).orders
      await perdona(id, 400)
      const { orders } = await fila(id)
      expect(orders[0]).toEqual(principal)
      expect(orders[1]).toMatchObject({ orderNumber: 'E-0001-2', paymentStatus: 'PAID' })
      expect([await perdonados(orders[0].id), await perdonados(orders[1].id)].map(d => d.length)).toEqual([0, 1])
    })

    it('ya falta otra cantidad, 409; no falta nada, 400; cancelado o sin aprobar, 409', async () => {
      const { id } = await abonado(1)
      for (const otra of [300, 699.99, 700.01]) await sinEscribir(() => perdona(id, otra), CAMBIO)
      await abono(id, 700, 700)
      await sinEscribir(() => perdona(id, 700), { statusCode: 400, message: 'Este encargo ya no debe nada: no hay nada que perdonar.' })
      await prisma.workOrder.update({ where: { id }, data: { status: 'CANCELLED' } })
      await sinEscribir(() => perdona(id, 700), CERRADO)
      const nuevo = await crearEncargo(v, alta(await cliente(v), { draft: precio(1000) }), quien())
      await sinEscribir(() => perdona(nuevo.id, 1000), {
        statusCode: 409,
        message: 'Este encargo todavía no está aprobado: no se puede perdonar.',
      })
    })

    it('esperando en la terminal, 409: ahí pueden estar cobrándolo', async () => {
      const { id, orderId } = await abonado(1)
      await esperandoEnLaTerminal(orderId)
      await sinEscribir(() => perdona(id, 700), {
        statusCode: 409,
        code: 'WORK_ORDER_AT_TERMINAL',
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para perdonar.',
      })
    })

    it('lo perdonan dos personas a la vez: una sola vez', async () => {
      const { id, orderId } = await abonado(1)
      const pedido = { expectedVersion: await version(id), amount: D(700), reason: 'x' }
      const [una, otra] = await cruzar(
        prisma,
        () => perdonar(v, id, pedido, quien()).then(f => f.money!.remaining),
        () => perdonar(v, id, pedido, quien()).catch(e => e.code),
        /WITH RECURSIVE/,
      )
      expect([una, otra]).toEqual([0, 'WORK_ORDER_CHANGED'])
      expect(await perdonados(orderId)).toHaveLength(1)
    })

    it('un mes después, los reportes del mes de los abonos contestan lo mismo', async () => {
      const { id } = await abonado(30, 300, 1000, undefined, { ivaTratamiento: 'IVA_8' })
      const dia = diaDeNegocioDe(haceDias(30), ZONA)
      const foto = async () => ({ resumen: await resumen(dia), resultados: await getIncomeStatement(v, { from: dia, to: dia }) })
      const antes = await foto()
      expect(antes.resumen.workOrderPayments).toBe(300)
      expect(antes.resultados.revenue.taxByRate['0.08']).toBeGreaterThan(0)
      await perdona(id, 700)
      expect(await foto()).toEqual(antes)
      expect((await resumen(hoyDeNegocio(ZONA))).netSales).toBe(300)
    })

    it('en un negocio sin turnos, la descarga de Pagos dice «Abono» en todos sus cobros', async () => {
      const columna = async () => (await fetchPaymentsForExport(v, undefined, 50)).map(p => p.encargo)
      const perdonado = await encargo()
      await abono(perdonado, 400, 1000)
      await abono(perdonado, 300, 600)
      await perdona(perdonado, 300)
      expect(await columna()).toEqual(['Abono de encargo E-0001', 'Abono de encargo E-0001'])
      // El que sí se pagó completo sigue diciendo cuál lo liquidó.
      const pagado = await encargo()
      await abono(pagado, 400, 1000)
      await abono(pagado, 600, 600)
      expect((await columna()).slice(0, 2)).toEqual(['Encargo E-0002', 'Abono de encargo E-0002'])
    })
  })

  describe('«Liquidar saldo» del cliente', () => {
    const enLaLista = async (customerId: string) => (await getCustomers(v, 1, 50)).data.find(c => c.id === customerId)!
    const liquidar = (customerId: string) => settleCustomerBalance(v, customerId, undefined, staffId)

    it('dice aparte lo que debe en encargos, en la lista, en la ficha y al liquidar lo demás', async () => {
      const customerId = await cliente(v)
      await porCobrar(customerId, 100)
      await entrega(await encargo(1000, customerId), 1000, EL_1_DE_MARZO)
      await entrega((await abonado(1, 300, 800.5, customerId)).id, 500.5, EL_1_DE_MARZO)
      await abonado(1, 300, 5000, customerId) // en el taller: todavía no es deuda
      const pendingInWorkOrders = { count: 2, amount: 1500.5 }
      expect(await enLaLista(customerId)).toMatchObject({ pendingOrderCount: 3, pendingBalance: 1600.5, pendingInWorkOrders })
      expect(await getCustomerById(v, customerId)).toMatchObject({ pendingInWorkOrders })
      expect(await liquidar(customerId)).toMatchObject({ settledOrderCount: 1, settledAmount: 100, pendingInWorkOrders })
      expect(await enLaLista(customerId)).toMatchObject({ pendingOrderCount: 2, pendingBalance: 1500.5, pendingInWorkOrders })
    })

    it('sólo con encargos no liquida nada, lo dice y no escribe bitácora', async () => {
      const customerId = await cliente(v)
      await entrega(await encargo(1000, customerId), 1000, EL_1_DE_MARZO)
      jest.mocked(logAction).mockClear()
      const antes = await fotoQuieta()
      expect(await liquidar(customerId)).toEqual({
        settledOrderCount: 0,
        settledAmount: 0,
        message: 'Lo que debe es de encargos. Se cobra en Encargos, con su forma de pago.',
        pendingInWorkOrders: { count: 1, amount: 1000 },
      })
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
      expect(logAction).not.toHaveBeenCalled()
    })

    it('quien no debe encargos recibe lo de siempre', async () => {
      const [debe, nada] = [await cliente(v), await cliente(v)]
      await porCobrar(debe, 100)
      for (const id of [debe, nada]) {
        expect(await enLaLista(id)).not.toHaveProperty('pendingInWorkOrders')
        expect(await getCustomerById(v, id)).not.toHaveProperty('pendingInWorkOrders')
      }
      expect(await liquidar(nada)).toEqual({ settledOrderCount: 0, settledAmount: 0, message: 'No pending balance to settle' })
      expect(await liquidar(debe)).toEqual({ settledOrderCount: 1, settledAmount: 100, message: expect.any(String) })
    })
  })
})
