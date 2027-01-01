import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { juntarFichas } from '@/services/dashboard/juntarFichas.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { reconcileOrderFromPayments, settleStandalonePaymentInTx } from '@/services/tpv/payment.tpv.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

/**
 * Encargos, bloque 1a-2: el respaldo en la base. Aunque aparezca una puerta que nadie vio, la cuenta de un encargo no se cambia por
 * fuera, y la fecha de su venta la pone la base cuando queda pagada. Nunca rechaza dinero que ya entró.
 */
describe('Encargos: el disparador de la cuenta', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const RECHAZO = { statusCode: 400, code: 'WORK_ORDER_ACCOUNT', message: 'Esta cuenta es de un encargo: se cambia en Encargos.' }
  const HACE_UN_MES = new Date(Date.now() - 30 * 24 * 60 * 60_000)
  let v = ''
  let staffId = ''

  const encargo = async () => {
    const { id } = await crearEncargo(v, alta(await cliente(v)), { staffId, verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  /** De $100, con $40 abonados hace un mes. */
  const enCurso = async (cambios: { fiada?: boolean } = {}) =>
    cuentaDeEncargo(await encargo(), {
      total: 100,
      abonos: [{ importe: 40, cuando: HACE_UN_MES, metodo: 'CREDIT_CARD' }],
      ...cambios,
    })
  const pagada = async () =>
    cuentaDeEncargo(await encargo(), {
      total: 100,
      abonos: [{ importe: 100, cuando: HACE_UN_MES, metodo: 'CREDIT_CARD' }],
      pagadaEn: HACE_UN_MES,
    })
  /** De $100, sin encargo. */
  const deCien = (cambios: Partial<Prisma.OrderUncheckedCreateInput> = {}) => ({
    venueId: v,
    orderNumber: randomUUID(),
    contratoDePrecio: 'IVA_INCLUIDO' as const,
    subtotal: 100,
    taxAmount: 0,
    total: 100,
    remainingBalance: 100,
    createdAt: HACE_UN_MES,
    ...cambios,
  })
  const crear = (cambios: Partial<Prisma.OrderUncheckedCreateInput> = {}) => prisma.order.create({ data: deCien(cambios) })
  const leer = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })
  const cambiar = (id: string, data: Prisma.OrderUncheckedUpdateInput) => prisma.order.update({ where: { id }, data })
  const conPermiso = <T>(hacer: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      return hacer(tx)
    })
  const [, , cobrarConTarjeta] = COBROS_DE_60.find(([, metodo]) => metodo === 'CREDIT_CARD')!
  /** Lo que falta ya se cobró, pero la cuenta no se enteró. */
  const cobrarSinAvisarle = (orderId: string) =>
    prisma.payment.create({
      data: { venueId: v, orderId, amount: 60, netAmount: 60, feePercentage: 0, feeAmount: 0, method: 'CREDIT_CARD', status: 'COMPLETED' },
    })
  const devolverDesdeLaTerminal = async (orderId: string) => {
    const { id } = await prisma.payment.findFirstOrThrow({ where: { orderId, method: 'CREDIT_CARD' } })
    const datos = { venueId: v, originalPaymentId: id, amount: 1000, reason: 'CUSTOMER_REQUEST', isPartialRefund: true, currency: 'MXN' }
    await recordRefund(v, { ...datos, idempotencyKey: randomUUID() } as Parameters<typeof recordRefund>[1], staffId)
    expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(1)
  }

  beforeAll(async () => {
    v = await sucursal()
    // Las cuentas de la cola piden un plan de pago.
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
    staffId = await persona(v)
  })
  afterAll(async () => {
    await limpiarNegocioDePrueba(v)
    await limpiar()
  })

  describe('lo que sólo cambia Encargos', () => {
    let otroEncargo = ''
    beforeAll(async () => {
      otroEncargo = (await encargo()).id
    })

    it.each<[campo: string, data: () => Prisma.OrderUncheckedUpdateInput]>([
      ['el subtotal', () => ({ subtotal: 90 })],
      ['el descuento', () => ({ discountAmount: 10 })],
      ['el cargo por servicio', () => ({ serviceChargeAmount: 10 })],
      ['el impuesto', () => ({ taxAmount: 10 })],
      ['la fecha', () => ({ createdAt: new Date() })],
      ['pasarla a otro encargo', () => ({ workOrderId: otroEncargo })],
      ['quitarle el encargo', () => ({ workOrderId: null })],
      ['cancelarla', () => ({ status: 'CANCELLED' })],
      ['borrarla', () => ({ status: 'DELETED' })],
      ['el subtotal, al quedar pagada', () => ({ subtotal: 40, paymentStatus: 'PAID' })],
    ])('%s: se rechaza, y con el permiso pasa', async (_campo, data) => {
      const cuenta = await enCurso()
      await expect(cambiar(cuenta.id, data())).rejects.toMatchObject(RECHAZO)
      expect(await leer(cuenta.id)).toEqual(cuenta)
      await conPermiso(tx => tx.order.update({ where: { id: cuenta.id }, data: data() }))
    })

    it('ponerle un encargo a una venta que no lo tenía: se rechaza', async () => {
      const { id } = await crear()
      await expect(cambiar(id, { workOrderId: (await encargo()).id })).rejects.toMatchObject(RECHAZO)
    })

    it('nacer pagada: se rechaza, también con el permiso, porque se saltaría la fecha', async () => {
      const data = deCien({ workOrderId: (await encargo()).id, paymentStatus: 'PAID' })
      await expect(prisma.order.create({ data })).rejects.toMatchObject(RECHAZO)
      await expect(conPermiso(tx => tx.order.create({ data }))).rejects.toMatchObject(RECHAZO)
    })

    it.each<[como: string, cambia: (id: string) => Promise<unknown>]>([
      ['update', id => cambiar(id, { subtotal: 90 })],
      ['updateMany', id => prisma.order.updateMany({ where: { id }, data: { subtotal: 90 } })],
      ['updateManyAndReturn', id => prisma.order.updateManyAndReturn({ where: { id }, data: { subtotal: 90 } })],
      ['upsert', id => prisma.order.upsert({ where: { id }, update: { subtotal: 90 }, create: deCien() })],
      ['$executeRaw', id => prisma.$executeRaw`UPDATE "Order" SET subtotal = 90 WHERE id = ${id}`],
      ['$executeRawUnsafe', id => prisma.$executeRawUnsafe('UPDATE "Order" SET subtotal = 90 WHERE id = $1', id)],
      ['$queryRaw', id => prisma.$queryRaw`UPDATE "Order" SET subtotal = 90 WHERE id = ${id} RETURNING id`],
      ['$queryRawUnsafe', id => prisma.$queryRawUnsafe('UPDATE "Order" SET subtotal = 90 WHERE id = $1 RETURNING id', id)],
      ['una transacción', id => prisma.$transaction(tx => tx.order.update({ where: { id }, data: { subtotal: 90 } }))],
      ['un lote', id => prisma.$transaction([prisma.order.update({ where: { id }, data: { subtotal: 90 } })])],
      [
        'una escritura anidada en su cobro',
        async id => {
          const { id: cobro } = await prisma.payment.findFirstOrThrow({ where: { orderId: id } })
          return prisma.payment.update({ where: { id: cobro }, data: { order: { update: { subtotal: 90 } } } })
        },
      ],
    ])('por %s llega como el mismo 400 de las puertas, y queda en el registro', async (_como, cambia) => {
      const { id } = await enCurso()
      jest.mocked(logger.warn).mockClear()
      await expect(cambia(id)).rejects.toMatchObject(RECHAZO)
      const avisos = (jest.mocked(logger.warn).mock.calls as unknown[][]).filter(([texto]) => /^\[encargos\]/.test(String(texto)))
      // Sin datos de la cuenta: sólo qué operación fue.
      expect(avisos.map(([, datos]) => Object.keys(datos as object).sort())).toEqual([['model', 'operation']])
    })
  })

  describe('la fecha de la venta', () => {
    const esVentaDesde = async (id: string, antes: number) => {
      const venta = await leer(id)
      expect(venta).toMatchObject({ paymentStatus: 'PAID', clientCreatedAt: null })
      expect(venta.createdAt.getTime()).toBeGreaterThanOrEqual(antes)
      expect(venta.createdAt.getTime()).toBeLessThanOrEqual(Date.now())
    }
    const CERO = new Prisma.Decimal(0)
    const cerrarSinDinero = async (id: string, permiso: 'on' | 'off') => {
      await cobrarSinAvisarle(id)
      await withDeadlockRetry(
        async tx => {
          await tx.$executeRaw`SELECT set_config('avoqado.encargo', ${permiso}, true)`
          await settleStandalonePaymentInTx(tx, v, id, { amount: CERO, tipAmount: CERO, shiftId: null }, staffId)
        },
        { etiqueta: 'prueba' },
      )
    }

    it.each<[camino: string, liquida: (id: string) => Promise<unknown>]>([
      ...COBROS_DE_60.map(([nombre, , cobra]): [string, (id: string) => Promise<unknown>] => [
        nombre,
        orderId => cobra({ venueId: v, staffId, orderId }),
      ]),
      [
        'la terminal, con un cobro que se registró sin llegar a la cuenta',
        async id => {
          await cobrarSinAvisarle(id)
          await reconcileOrderFromPayments(id)
        },
      ],
      ['el cierre sin dinero', id => cerrarSinDinero(id, 'off')],
      ['el cierre sin dinero, con el permiso', id => cerrarSinDinero(id, 'on')],
      [
        'con el permiso, aunque traiga otra fecha',
        id => conPermiso(tx => tx.order.update({ where: { id }, data: { paymentStatus: 'PAID', createdAt: HACE_UN_MES } })),
      ],
    ])('es la de quedar pagada: %s', async (_camino, liquida) => {
      const { id } = await enCurso()
      await cambiar(id, { clientCreatedAt: HACE_UN_MES })
      const antes = Date.now()
      await liquida(id)
      await esVentaDesde(id, antes)
    })

    it('es la de quedar pagada, aunque Encargos ya la hubiera cancelado: el dinero que llega después entra', async () => {
      const { id } = await enCurso()
      await conPermiso(tx => tx.order.update({ where: { id }, data: { status: 'CANCELLED' } }))
      const antes = Date.now()
      await cobrarConTarjeta({ venueId: v, staffId, orderId: id })
      await esVentaDesde(id, antes)
    })

    it('es la de ese instante, no la del inicio de la transacción, y en UTC aunque la sesión esté en otra zona', async () => {
      const { id } = await enCurso()
      let antes = Infinity
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Tokyo'`
        await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.05)`
        antes = Date.now()
        await tx.order.update({ where: { id }, data: { paymentStatus: 'PAID' } })
      })
      await esVentaDesde(id, antes)
    })

    it('fiada y pagada en efectivo sin internet: el cobro conserva la hora del aparato; la venta, la de llegada', async () => {
      const { id } = await enCurso({ fiada: true })
      const enElAparato = Date.now() - 20 * 60_000
      const antes = Date.now()
      const [ack] = await processIntents({
        venueId: v,
        staffId,
        deviceId: randomUUID(),
        intents: [
          {
            id: randomUUID(),
            type: 'PAY_CASH',
            payload: { orderId: id, amountCents: 6000, tipCents: 0, method: 'CASH' },
            createdAtLocal: enElAparato,
          },
        ],
        authorizeIntent: () => true,
      })
      expect(ack.status).toBe('ACKED')
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: id, method: 'CASH' } })
      expect(cobro.clientCreatedAt?.getTime()).toBe(enElAparato)
      await esVentaDesde(id, antes)
    })

    describe('no se mueve', () => {
      it.each<[que: string, hace: (id: string) => Promise<unknown>]>([
        ['con un abono', id => payCashOrder(v, id, { amount: 1000, staffId, idempotencyKey: randomUUID() })],
        ['al cambiarle el cliente', async id => cambiar(id, { customerId: await cliente(v) })],
        ['con la forma de dividir', id => cambiar(id, { splitType: 'EQUALPARTS' })],
        ['al entregarla debiendo', id => cambiar(id, { payLater: true })],
        ['al devolver un abono desde la terminal', devolverDesdeLaTerminal],
        ['al cerrarla como devuelta', id => cambiar(id, { paymentStatus: 'REFUNDED' })],
      ])('en curso, %s', async (_que, hace) => {
        const { id } = await enCurso()
        await hace(id)
        expect(await leer(id)).toMatchObject({ createdAt: HACE_UN_MES })
      })

      it.each<[que: string, hace: (id: string) => Promise<unknown>]>([
        ['al devolver desde la terminal', devolverDesdeLaTerminal],
        [
          'al juntar las fichas del cliente',
          async id => {
            const quedaId = await cliente(v, { phone: '5550000001' })
            const seVa = (await leer(id)).customerId!
            await prisma.customer.update({ where: { id: seVa }, data: { phone: '+525550000001' } })
            const junta = await juntarFichas({ venueId: v, quedaId, seVanIds: [seVa] }, { motivo: 'Prueba' })
            expect(junta).toMatchObject({ juntadas: true })
            expect(await leer(id)).toMatchObject({ customerId: quedaId })
          },
        ],
        ['al guardarla otra vez', id => cambiar(id, { paymentStatus: 'PAID', paidAmount: 100, status: 'COMPLETED' })],
        ['al cerrarla como devuelta', id => cambiar(id, { paymentStatus: 'REFUNDED' })],
      ])('ya pagada, %s', async (_que, hace) => {
        const { id } = await pagada()
        await hace(id)
        expect(await leer(id)).toMatchObject({ createdAt: HACE_UN_MES })
      })
    })
  })

  it('una venta sin encargo queda como hoy: pagarla no le mueve la fecha, y todo se puede editar', async () => {
    const { id } = await crear({ clientCreatedAt: HACE_UN_MES })
    await payCashOrder(v, id, { amount: 10000, staffId, idempotencyKey: randomUUID() })
    expect(await leer(id)).toMatchObject({ paymentStatus: 'PAID', createdAt: HACE_UN_MES, clientCreatedAt: HACE_UN_MES })
    const otra = new Date('2026-01-15T18:00:00.000Z')
    await cambiar(id, { createdAt: otra, subtotal: 90, discountAmount: 5, serviceChargeAmount: 5, taxAmount: 5, status: 'CANCELLED' })
    expect(await leer(id)).toMatchObject({ createdAt: otra, status: 'CANCELLED' })
    await crear({ paymentStatus: 'PAID' })
  })
})
