import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { getContext, runWithContext } from '@/observability/executionContext'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { abonar, cajasParaCobrar } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
import { fotoQuieta, loQueCambio, type Fila } from '../../__helpers__/loQueCambio'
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
const hace = (horas: number) => new Date(Date.now() - horas * HORA)

/** Encargos, bloque 1a-3a, tarea 3: a qué caja entra el efectivo de un abono. */
describe('Encargos: la caja de un abono', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal()
    staffId = await persona(v)
  })
  afterEach(async () => {
    await limpiarNegocioDePrueba(v)
    await prisma.cashDrawerSession.deleteMany({ where: { venueId: v } })
    await prisma.shift.deleteMany({ where: { venueId: v } })
    await prisma.terminal.deleteMany({ where: { venueId: v } })
    await prisma.cashRegister.deleteMany({ where: { venueId: v } })
  })
  afterAll(limpiar)

  const extra = async (name = 'Barra') => (await prisma.cashRegister.create({ data: { venueId: v, name } })).id
  /** Una caja abierta, con su turno; `null` es la principal. */
  const abierta = async (cashRegisterId: string | null, quien = 'Lupita', desde = hace(1)) => {
    const { id: shiftId } = await prisma.shift.create({ data: { venueId: v, staffId, startTime: desde, cashRegisterId } })
    const { id } = await prisma.cashDrawerSession.create({
      data: {
        venueId: v,
        cashRegisterId,
        shiftId,
        openedByStaffId: staffId,
        openedByName: quien,
        openedAt: desde,
        startingAmount: new Prisma.Decimal(500),
      },
    })
    return { id, shiftId }
  }

  describe('un abono en efectivo', () => {
    let id = ''
    beforeEach(async () => {
      const draft = borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }] })] })
      ;({ id } = await crearEncargo(v, alta(await cliente(v), { draft }), quien()))
      await aprobar(id)
    })
    const quien = () => ({ staffId, verCostos: false, verLiga: false })
    const abono = (cashRegister?: string, method: 'CASH' | 'CREDIT_CARD' = 'CASH') => {
      const pesos = { amount: new Prisma.Decimal(300), expectedRemaining: new Prisma.Decimal(1000) }
      return abonar(v, id, { moneyKey: randomUUID(), method, cashRegister, ...pesos }, quien())
    }
    const nadaCambio = async (falla: () => Promise<unknown>, message: string) => {
      const antes = await fotoQuieta()
      await expect(falla()).rejects.toMatchObject({ statusCode: 400, code: 'WORK_ORDER_REGISTER', message })
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
    }
    const enElHistorial = async () => (await historialDe(v, id, 1, 1)).events[0].data

    it('con dos cajas abiertas hay que escoger una', async () => {
      await abierta(null)
      await abierta(await extra())
      await nadaCambio(() => abono(), 'Escoge a qué caja entra el efectivo.')
    })

    it.each(['Barra', 'Caja principal'])('entra a la que se escogió, %s, y a su turno; la otra no cambia', async name => {
      const barra = await extra()
      const cajas = { 'Caja principal': await abierta(null), Barra: await abierta(barra) }
      const [suya, otra] = name === 'Barra' ? [cajas.Barra, cajas['Caja principal']] : [cajas['Caja principal'], cajas.Barra]
      const cashRegisterId = name === 'Barra' ? barra : null

      const antes = await fotoQuieta()
      const { money } = await abono(cashRegisterId ?? 'PRINCIPAL')
      const cambios = loQueCambio(antes, await fotoQuieta())
      expect(await prisma.payment.findFirstOrThrow({ where: { venueId: v } })).toMatchObject({ cashRegisterId, shiftId: suya.shiftId })
      expect(cambios.filter(c => c.tabla === 'CashDrawerEvent').map(c => c.despues)).toMatchObject([{ sessionId: suya.id, amount: 300 }])
      expect(cambios.filter(c => c.tabla === 'Shift').map(c => c.fila)).toMatchObject([{ id: suya.shiftId, totalSales: 300 }])
      expect(cambios.some(c => c.fila.id === otra.id || c.fila.id === otra.shiftId)).toBe(false)
      expect(money!.movements).toMatchObject([{ register: name, method: 'CASH' }])
      expect(await enElHistorial()).toEqual({ folio: 'E-0001', quoteNumber: 1, amount: 300, method: 'CASH', register: name })
    })

    it('con una sola abierta, entra a ésa aunque no la digan', async () => {
      const barra = await extra()
      const { id: sessionId } = await abierta(barra)
      expect((await abono()).money!.movements).toMatchObject([{ register: 'Barra' }])
      expect(await prisma.cashDrawerEvent.findMany({ where: { venueId: v } })).toMatchObject([{ sessionId }])
    })

    it('una que no está abierta, no', async () => {
      await abierta(null)
      const barra = await extra()
      await nadaCambio(() => abono(barra), 'Esa caja no está abierta. Escoge otra.')
    })

    const cerrada = async (dias: number) => {
      const { id, shiftId } = await abierta(null, 'Lupita', hace(24 * dias + 8))
      await prisma.cashDrawerSession.update({ where: { id }, data: { status: 'CLOSED', closedAt: hace(24 * dias) } })
      await prisma.shift.update({ where: { id: shiftId }, data: { status: 'CLOSED', endTime: hace(24 * dias) } })
    }
    it('sin ninguna abierta en un negocio que usa caja, primero se abre', async () => {
      await cerrada(29)
      await nadaCambio(() => abono(), 'Abre la caja en el punto de venta para recibir efectivo.')
      await nadaCambio(() => abono('PRINCIPAL'), 'Abre la caja en el punto de venta para recibir efectivo.')
    })

    it.each([
      ['nunca usó caja', async () => undefined],
      ['lleva más de 30 días sin usarla', () => cerrada(31)],
    ])('un negocio que %s lo recibe sin caja', async (_, antes) => {
      await antes()
      expect((await abono()).money).toMatchObject({ received: 300, movements: [{ register: null }] })
      expect(await prisma.payment.findFirstOrThrow({ where: { venueId: v } })).toMatchObject({ cashRegisterId: null, shiftId: null })
      expect(await prisma.cashDrawerEvent.count({ where: { venueId: v } })).toBe(0)
      expect(await enElHistorial()).not.toHaveProperty('register')
    })

    it('la tarjeta de otra terminal no pide caja ni entra a una', async () => {
      await abierta(null)
      const barra = await extra()
      await abierta(barra)
      expect((await abono(undefined, 'CREDIT_CARD')).money!.movements).toMatchObject([{ register: null }])
      expect(await prisma.cashDrawerEvent.count({ where: { venueId: v } })).toBe(0)
      // El punto de venta guarda en todo cobro la caja de su aparato, también en uno con tarjeta.
      await prisma.payment.updateMany({ where: { venueId: v }, data: { cashRegisterId: barra } })
      expect((await fichaDe(v, id, quien())).money!.movements).toMatchObject([{ register: null }])
    })

    it('la caja de un abono no se queda para otro cobro de la misma petición', async () => {
      const barra = await extra()
      await abierta(barra)
      await runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /prueba' }, async () => {
        await abono(barra)
        expect(getContext()?.cajaDelCobroPedida).toBeUndefined()
      })
    })
  })

  it('las cajas para escoger: las abiertas, con quién abrió cada una, y si el negocio usa caja', async () => {
    expect(await cajasParaCobrar(v)).toEqual({ open: [], usesCash: false })
    const [antes, luego] = [hace(5), hace(1)]
    await abierta(null, 'Lupita', antes)
    const barra = await extra()
    await abierta(barra, '', luego)
    expect(await cajasParaCobrar(v)).toEqual({
      open: [
        { register: 'PRINCIPAL', name: 'Caja principal', openedAt: antes.toISOString(), openedBy: 'Lupita' },
        { register: barra, name: 'Barra', openedAt: luego.toISOString(), openedBy: null },
      ],
      usesCash: true,
    })
    await prisma.cashDrawerSession.updateMany({ where: { venueId: v }, data: { status: 'CLOSED', closedAt: hace(0) } })
    expect(await cajasParaCobrar(v)).toEqual({ open: [], usesCash: true })
  })

  /** Foto fija de lo que escribía antes de Encargos: otro cobro a mano no gana ni pierde una columna. */
  describe('«Pago manual» y el asistente, que no dicen su caja, escriben lo de siempre', () => {
    const normal = () =>
      prisma.order.create({
        data: {
          venueId: v,
          orderNumber: randomUUID(),
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: 300,
          taxAmount: 0,
          total: 300,
          remainingBalance: 300,
          items: { create: { productName: 'Collar', quantity: 1, unitPrice: 300, taxAmount: 0, total: 300 } },
        },
      })
    const lisa = (nombres: Record<string, string>, fila: Fila) =>
      JSON.parse(
        JSON.stringify(fila, (_, x) =>
          typeof x !== 'string' ? x : (nombres[x] ?? (/^\d{4}-\d\d-\d\dT/.test(x) ? '<hora>' : x.replace(/c[a-z0-9]{24}$/, '<id>'))),
        ),
      )
    const COBRO = {
      tabla: 'Payment',
      id: '<id>',
      venueId: '<sucursal>',
      orderId: '<cuenta>',
      shiftId: '<turno principal>',
      type: 'REGULAR',
      amount: 100,
      tipAmount: 10,
      netAmount: 110,
      feeAmount: 0,
      feePercentage: 0,
      cashRoundingAmount: 0,
      source: 'POS',
      status: 'COMPLETED',
      splitType: 'FULLPAYMENT',
      sinCaja: false,
      originSystem: 'AVOQADO',
      syncStatus: 'PENDING',
      processedById: '<persona>',
      idempotencyKey: '<llave>',
      processorData: {
        manualEntry: true,
        shadowOrder: false,
        recordedByStaffId: '<persona>',
        manualPaymentRequestHash: expect.any(String),
      },
      createdAt: '<hora>',
      updatedAt: '<hora>',
    }
    const DE_TODOS = [
      {
        tabla: 'Order',
        total: 310,
        tipAmount: 10,
        paidAmount: 110,
        remainingBalance: 200,
        paymentStatus: 'PARTIAL',
        updatedAt: '<hora>',
      },
      { tabla: 'PaymentAllocation', id: '<id>', paymentId: '<id>', orderId: '<cuenta>', amount: 100, createdAt: '<hora>' },
      { tabla: 'Shift', totalSales: 100, totalTips: 10, totalOrders: 1, updatedAt: '<hora>' },
      {
        tabla: 'VenueTransaction',
        id: '<id>',
        venueId: '<sucursal>',
        paymentId: '<id>',
        type: 'PAYMENT',
        status: 'PENDING',
        grossAmount: 110,
        feeAmount: 0,
        netAmount: 110,
        createdAt: '<hora>',
      },
    ]
    const EN_LA_PRINCIPAL = [
      {
        tabla: 'CashDrawerEvent',
        id: '<id>',
        venueId: '<sucursal>',
        sessionId: '<principal>',
        orderId: '<cuenta>',
        localId: 'srv-cash-sale:<id>',
        type: 'CASH_SALE',
        amount: 110,
        cashRoundingAmount: 0,
        staffId: '<persona>',
        staffName: 'Persona Prueba',
        posteriorAlCierre: false,
        avisadosA: [],
        createdAt: '<hora>',
      },
      { tabla: 'CashDrawerSession', updatedAt: '<hora>' },
    ]

    it.each([
      ['CASH', { fundsFlow: 'CASH_DRAWER', posRawData: { cajaDeLaVenta: '<principal>' } }, EN_LA_PRINCIPAL],
      ['BANK_TRANSFER', { fundsFlow: 'EXTERNAL_RECORDED' }, []],
    ] as const)('%s', async (method, suyo, enLaCaja) => {
      await abierta(await extra())
      const principal = await abierta(null)
      const { id: orderId } = await normal()
      // Con un aparato detrás: si se preparara la caja de un cobro que no la dijo, el pago ganaría la hora.
      const terminalSerial = `SER-${randomUUID()}`
      await prisma.terminal.create({ data: { venueId: v, serialNumber: terminalSerial, name: 'Tablet', type: 'POS_ANDROID' } })
      const llave = randomUUID()
      const nombres = { [v]: '<sucursal>', [staffId]: '<persona>', [orderId]: '<cuenta>', [llave]: '<llave>' }
      Object.assign(nombres, { [principal.id]: '<principal>', [principal.shiftId]: '<turno principal>' })

      const antes = await fotoQuieta()
      await runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /prueba', terminalSerial }, () =>
        createManualPayment(v, staffId, {
          orderId,
          amount: '100',
          tipAmount: '10',
          taxAmount: '0',
          discountAmount: '0',
          method,
          source: 'POS',
          idempotencyKey: llave,
        }),
      )
      const filas = loQueCambio(antes, await fotoQuieta()).map(c => ({ tabla: c.tabla, ...lisa(nombres, c.despues!) }))
      const esperadas = [...DE_TODOS, { ...COBRO, method, ...suyo }, ...enLaCaja]
      const porTabla = (a: { tabla: string }, b: { tabla: string }) => a.tabla.localeCompare(b.tabla)
      expect(filas.sort(porTabla)).toEqual(esperadas.sort(porTabla))
    })
  })
})
