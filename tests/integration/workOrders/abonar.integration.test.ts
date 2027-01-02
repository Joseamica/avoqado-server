import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { registerPaymentTools } from '@/mcp/tools/payments'
import * as pagoManual from '@/services/dashboard/manualPayment.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { abonar, type AbonoInput } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { abrirCuentaEnTx, saldoDelEncargo } from '@/services/workOrders/cuenta'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import * as reintento from '@/utils/serializableRetry'
import { aparcarLaSiguienteTransaccion, aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { DESDE_ENCARGOS, alta, borrador, cuentaDeEncargo, escenarioDeEncargos, mover, pieza } from '../../__helpers__/encargos'
import { fotoQuieta, loQueCambio } from '../../__helpers__/loQueCambio'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'
import { mundoDelAsistente } from '../mcp/ensena/_mundo'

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

const D = (n: number) => new Prisma.Decimal(n)

/** Encargos, bloque 1a-3a, tarea 3: anotar un abono, sin cobrar de más ni dos veces. */
describe('Encargos: abonar', () => {
  const { sucursal, persona, cliente, ajustar, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal()
    staffId = await persona(v)
  })
  afterEach(() => limpiarNegocioDePrueba(v))
  afterAll(limpiar)

  const quien = (persona = staffId) => ({ staffId: persona, verCostos: false, verLiga: false })
  const encargo = async (total = 1000, { sinAprobar = false, venueId = v } = {}) => {
    const draft = borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId), { draft }), quien())
    if (!sinAprobar) await aprobar(id)
    return id
  }
  const pedir = (importe: number, falta: number, mas: Partial<AbonoInput> = {}): AbonoInput => ({
    moneyKey: randomUUID(),
    amount: D(importe),
    method: 'BANK_TRANSFER',
    expectedRemaining: D(falta),
    ...mas,
  })
  const abono = (id: string, p: AbonoInput, persona?: string) => abonar(v, id, p, quien(persona))
  const cuentas = (workOrderId: string) => prisma.order.findMany({ where: { workOrderId }, orderBy: { createdAt: 'asc' } })
  const cobros = (workOrderId: string) => prisma.payment.count({ where: { order: { workOrderId } } })
  const enElHistorial = async (id: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action === 'WORK_ORDER_PAYMENT_ADDED').map(e => e.data)
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }

  describe('el dinero que entra', () => {
    it('el primero abre la cuenta y la deja a medias; el que liquida, pagada; y la ficha lo va diciendo', async () => {
      const id = await encargo()
      const sinMas = {
        ...{ forgiven: 0, returned: 0, depositMissing: 0, deliveredAt: null, dueOn: null },
        ...{ terminal: { any: false, needsUpdate: 0 }, atTerminal: null },
      }
      expect((await fichaDe(v, id, quien())).money).toEqual({
        agreed: 1000,
        receivedBefore: 0,
        received: 0,
        remaining: 1000,
        ...sinMas,
        accounts: [],
        movements: [],
      })

      const primera = await abono(id, pedir(300, 1000, { note: 'Anticipo' }))
      const [cuenta] = await cuentas(id)
      expect(cuenta).toMatchObject({ paymentStatus: 'PARTIAL', orderNumber: 'E-0001', createdById: staffId })
      expect(primera).toMatchObject({ id, version: 2 })
      const ella = { orderId: cuenta.id, folio: 'E-0001', additional: false, total: 1000, invoicedOutsideAt: null, canMarkInvoiced: false }
      const transferencia = {
        id: expect.any(String),
        kind: 'PAYMENT',
        at: expect.any(String),
        amount: 300,
        tip: 0,
        method: 'BANK_TRANSFER',
        by: 'Persona Prueba',
        register: null,
        manual: true,
        note: 'Anticipo',
        correction: false,
        of: null,
        enteredAmount: 300,
        reopened: false,
        refundable: 300,
        refundWays: [], // sin el permiso de regresar
        correctable: false,
        stillOwedAvailable: false,
        orderId: cuenta.id,
      }
      expect(primera.money).toEqual({
        agreed: 1000,
        receivedBefore: 0,
        received: 300,
        remaining: 700,
        ...sinMas,
        accounts: [{ ...ella, state: 'OPEN', remaining: 700, saleOn: null }],
        movements: [transferencia],
      })

      const ultima = await abono(id, pedir(700, 700, { method: 'CREDIT_CARD' }))
      expect(ultima.money).toEqual({
        agreed: 1000,
        receivedBefore: 0,
        received: 1000,
        remaining: 0,
        ...sinMas,
        accounts: [{ ...ella, state: 'PAID', remaining: 0, saleOn: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) }],
        movements: [
          { ...transferencia, note: undefined, amount: 700, enteredAmount: 700, refundable: 700, method: 'CREDIT_CARD' },
          transferencia,
        ],
      })
      expect(await cuentas(id)).toMatchObject([{ id: cuenta.id, paymentStatus: 'PAID', status: 'COMPLETED' }])
      expect(await enElHistorial(id)).toEqual([
        { folio: 'E-0001', quoteNumber: 1, amount: 700, method: 'CREDIT_CARD' },
        { folio: 'E-0001', quoteNumber: 1, amount: 300, method: 'BANK_TRANSFER' },
      ])
    })

    it('la tarjeta es de otra terminal: se anota sin comisión y nadie espera que Avoqado la deposite', async () => {
      const id = await encargo()
      await abono(id, pedir(300, 1000, { method: 'DEBIT_CARD', note: 'De la otra terminal' }))
      expect(await prisma.payment.findFirstOrThrow({ where: { order: { workOrderId: id } } })).toMatchObject({
        fundsFlow: 'EXTERNAL_RECORDED',
        feeAmount: D(0),
        netAmount: D(300),
        merchantAccountId: null,
        processorData: expect.objectContaining({ reason: 'De la otra terminal' }),
      })
    })

    it('con algo recibido antes de usar Avoqado, sólo se cobra el resto', async () => {
      const id = await encargo()
      await prisma.workOrder.update({ where: { id }, data: { receivedBefore: 400 } })
      const { money } = await abono(id, pedir(100, 600))
      expect(money).toMatchObject({ agreed: 1000, receivedBefore: 400, received: 100, remaining: 500, accounts: [{ total: 600 }] })
    })

    it('entregado debiendo, sí se puede', async () => {
      const id = await encargo()
      await abono(id, pedir(300, 1000))
      await prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED' } })
      expect((await abono(id, pedir(700, 700))).money).toMatchObject({ received: 1000, remaining: 0 })
    })

    it('si el servidor muere entre abrir la cuenta y cobrar, el siguiente intento usa la misma', async () => {
      const id = await encargo()
      const p = pedir(300, 1000)
      const muere = jest.spyOn(pagoManual, 'createManualPayment').mockRejectedValueOnce(new Error('se apagó'))
      await expect(abono(id, p)).rejects.toThrow('se apagó')
      muere.mockRestore()
      const [vacia] = await cuentas(id)
      expect(vacia).toMatchObject({ paymentStatus: 'PENDING' })
      expect((await abono(id, p)).money).toMatchObject({ received: 300, accounts: [{ orderId: vacia.id }] })
      expect(await cuentas(id)).toHaveLength(1)
    })
  })

  describe('la misma llave', () => {
    it('un solo cobro, aunque ya quedó pagada, entregada o cancelada, y aunque la mande otra persona', async () => {
      const id = await encargo()
      const p = pedir(1000, 1000)
      const primera = await abono(id, p)
      expect(primera.money).toMatchObject({ received: 1000, remaining: 0 })
      const antes = await fotoQuieta()
      expect(await abono(id, p)).toEqual(primera)
      expect(await abono(id, { ...p, note: 'otra nota', expectedRemaining: D(5) }, await persona(v))).toEqual(primera)
      expect(loQueCambio(antes, await fotoQuieta()).map(c => c.tabla)).toEqual(['Staff', 'StaffVenue']) // la otra persona

      for (const status of ['DELIVERED', 'CANCELLED'] as const) {
        await prisma.workOrder.update({ where: { id }, data: { status } })
        expect(await abono(id, p)).toMatchObject({ status, money: { received: 1000 } })
      }
      expect(await cobros(id)).toBe(1)
      expect(await enElHistorial(id)).toHaveLength(1)
    })

    it('con otro importe, otra forma u otro encargo: 409, sin escribir', async () => {
      const [id, otro] = [await encargo(), await encargo()]
      const p = pedir(300, 1000)
      await abono(id, p)
      const antes = await fotoQuieta()
      const USADA = { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' }
      await expect(abono(id, { ...p, amount: D(200) })).rejects.toMatchObject(USADA)
      await expect(abono(id, { ...p, method: 'CREDIT_CARD' })).rejects.toMatchObject(USADA)
      await expect(abono(otro, p)).rejects.toMatchObject(USADA)
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
    })

    it('dos peticiones a la vez: un cobro, y las dos contestan la ficha', async () => {
      const id = await encargo()
      await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      const p = pedir(300, 1000)
      // La primera se queda con la cuenta tomada en su cobro; la segunda ya no encontró el pago y espera.
      const real = pagoManual.createManualPayment
      let aparcada!: ReturnType<typeof aparcarLaSiguienteTransaccion>
      const espia = jest.spyOn(pagoManual, 'createManualPayment').mockImplementationOnce((...args) => {
        aparcada = aparcarLaSiguienteTransaccion(prisma)
        return real(...args)
      })
      const primera = abono(id, p)
      while (!aparcada) await new Promise(r => setTimeout(r, 5))
      const pid = await aTiempo(aparcada.pid, 15_000, 'el primer cobro')
      const segunda = abono(id, p)
      const espera = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /WITH RECURSIVE/ })
      aparcada.soltar()
      aparcada.restaurar()
      const fichas = await Promise.all([primera, segunda])
      espia.mockRestore()
      expect(espera).not.toBeNull()
      expect(fichas.map(f => f.money?.received)).toEqual([300, 300])
      expect(await cobros(id)).toBe(1)
      expect(await enElHistorial(id)).toHaveLength(1)
    })
  })

  it('si la base no deja anotarlo ni repitiéndolo, lo dice en llano y con la misma llave se vuelve a intentar', async () => {
    const id = await encargo()
    const p = pedir(300, 1000)
    const choque = new ConflictError('Conflicto de concurrencia. Reintenta con la misma llave de idempotencia.', 'PAYMENT_RETRY_REQUIRED')
    const espia = jest.spyOn(pagoManual, 'createManualPayment').mockRejectedValueOnce(choque)
    await expect(abono(id, p)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_RETRY_REQUIRED',
      message: 'No se pudo anotar. Vuelve a intentarlo.',
    })
    espia.mockRestore()
    expect((await abono(id, p)).money).toMatchObject({ received: 300 })
  })

  it('el que liquida da los puntos, el sello y el vale una sola vez, aunque se repita su llave', async () => {
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
    const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 0 }
    await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
    const id = await encargo()
    const { customerId } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const premios = async () => [
      (await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).loyaltyPoints,
      await prisma.stampEvent.count({ where: { venueId: v, type: 'EARN' } }),
      await prisma.inventoryPosting.count({ where: { venueId: v } }),
    ]
    await abono(id, pedir(300, 1000))
    expect(await premios()).toEqual([0, 0, 0])
    const p = pedir(700, 700)
    await abono(id, p)
    expect(await premios()).toEqual([1000, 1, 1])
    await abono(id, p)
    expect(await premios()).toEqual([1000, 1, 1])
  })

  describe('lo que se estaba viendo', () => {
    it('si ya falta otra cifra, 409 y no se abre cuenta', async () => {
      const id = await encargo()
      await expect(abono(id, pedir(300, 900))).rejects.toMatchObject(CAMBIO)
      expect(await cuentas(id)).toEqual([])
    })

    /** Entre que se revisó y que se cobra, entra otro: la cuenta ya no debe lo que se revisó. */
    const conOtroEnMedio = (entra: () => Promise<unknown>) => {
      const real = pagoManual.createManualPayment
      return jest.spyOn(pagoManual, 'createManualPayment').mockImplementationOnce(async (...args) => {
        await entra()
        return real(...args)
      })
    }
    it.each([300, 1000])('dos abonos con la misma cifra a la vista: entra el de $%d y el otro no', async importe => {
      const id = await encargo()
      const espia = conOtroEnMedio(() => abono(id, pedir(importe, 1000)))
      await expect(abono(id, pedir(300, 1000))).rejects.toMatchObject(CAMBIO)
      espia.mockRestore()
      expect(await cobros(id)).toBe(1)
      expect((await fichaDe(v, id, quien())).money).toMatchObject({ received: importe, remaining: 1000 - importe })
    })

    it('si la base obliga a repetir el cobro, se compara otra vez', async () => {
      const id = await encargo()
      const espia = conOtroEnMedio(async () => {
        await abono(id, pedir(300, 1000))
        const choque = new Prisma.PrismaClientKnownRequestError('choque', { code: 'P2034', clientVersion: 'x' })
        jest.spyOn(reintento, 'withDeadlockRetry').mockRejectedValueOnce(choque)
      })
      await expect(abono(id, pedir(300, 1000))).rejects.toMatchObject(CAMBIO)
      espia.mockRestore()
      expect(reintento.withDeadlockRetry).toHaveBeenCalledTimes(2)
      jest.mocked(reintento.withDeadlockRetry).mockRestore()
      expect(await cobros(id)).toBe(1)
    })

    it('dos primeros abonos al mismo tiempo: una cuenta y un cobro', async () => {
      const id = await encargo()
      const intentos = [1, 2].map(() =>
        abono(id, pedir(300, 1000)).then(
          f => f.money?.received,
          e => e.code,
        ),
      )
      expect((await Promise.all(intentos)).sort()).toEqual([300, 'WORK_ORDER_CHANGED'])
      expect([await cobros(id), (await cuentas(id)).length]).toEqual([1, 1])
    })
  })

  describe('lo que no se puede', () => {
    it('más de lo que falta: dice cuánto sí cabe, y no abre cuenta; desde «Pago manual», lo mismo', async () => {
      const id = await encargo()
      const mal = {
        statusCode: 400,
        code: 'WORK_ORDER_AMOUNT',
        message: 'Es más de lo que falta. Anota $1,000.00 o menos.',
        details: { suggested: 1000 },
      }
      await expect(abono(id, pedir(1000.01, 1000))).rejects.toMatchObject(mal)
      expect(await cuentas(id)).toEqual([])
      const { id: orderId } = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      const aMano = { orderId, amount: '1000.01', tipAmount: '0', method: 'CASH', source: 'POS' } as const
      await expect(pagoManual.createManualPayment(v, staffId, aMano)).rejects.toMatchObject(mal)
    })

    const CENTAVO = 'Con eso faltaría $0.01. Anota $1,000.00.'
    it('dejar $0.01, desde Encargos o desde «Pago manual»', async () => {
      const id = await encargo()
      const mal = { statusCode: 400, code: 'WORK_ORDER_AMOUNT', message: CENTAVO, details: { suggested: 1000 } }
      await expect(abono(id, pedir(999.99, 1000))).rejects.toMatchObject(mal)
      const { id: orderId } = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      const aMano = (amount: string, tipAmount = '0') =>
        pagoManual.createManualPayment(v, staffId, { orderId, amount, tipAmount, method: 'CASH', source: 'POS' })
      await expect(aMano('999.99', '50')).rejects.toMatchObject(mal)
      expect(await cobros(id)).toBe(0)
      await aMano('999.98')
      expect((await fichaDe(v, id, quien())).money).toMatchObject({ received: 999.98, remaining: 0.02 })
      expect(await enElHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, amount: 999.98, method: 'CASH' }])
    })

    it('esperando en la terminal, tampoco desde «Pago manual»', async () => {
      const id = await encargo()
      const { id: orderId } = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      await prisma.order.update({ where: { id: orderId }, data: { terminalRequestedAt: new Date() } })
      const mal = {
        statusCode: 409,
        code: 'WORK_ORDER_AT_TERMINAL',
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para anotar un abono.',
      }
      await expect(abono(id, pedir(300, 1000))).rejects.toMatchObject(mal)
      const aMano = { orderId, amount: '300', tipAmount: '0', method: 'CASH', source: 'POS' } as const
      await expect(pagoManual.createManualPayment(v, staffId, aMano)).rejects.toMatchObject(mal)
      expect(await cobros(id)).toBe(0)
    })

    it('sin aprobar, 400; cancelado o ya pagado, 409; de otra sucursal, 404', async () => {
      await expect(abono(await encargo(1000, { sinAprobar: true }), pedir(300, 1000))).rejects.toMatchObject({ statusCode: 400 })
      const cancelado = await encargo()
      await cancelar(v, cancelado, { expectedVersion: 2, reason: 'Ya no' }, quien())
      await expect(abono(cancelado, pedir(300, 1000))).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      const pagado = await encargo()
      await abono(pagado, pedir(1000, 1000))
      await expect(abono(pagado, pedir(300, 1000))).rejects.toMatchObject(CAMBIO)
      await expect(abono(pagado, pedir(300, 0))).rejects.toMatchObject({ statusCode: 400 })
      await expect(abonar(await sucursal(), pagado, pedir(300, 1000), quien())).rejects.toMatchObject({ statusCode: 404 })
    })

    it('una cuenta que no es de un encargo acepta lo de siempre, también dejar un centavo', async () => {
      const { id: orderId } = await prisma.order.create({
        data: {
          venueId: v,
          orderNumber: randomUUID(),
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: 1000,
          taxAmount: 0,
          total: 1000,
          remainingBalance: 1000,
          terminalRequestedAt: new Date(),
        },
      })
      const aMano = { orderId, amount: '999.99', tipAmount: '0', method: 'CASH', source: 'POS' } as const
      await expect(pagoManual.createManualPayment(v, staffId, aMano)).resolves.toMatchObject({ amount: D(999.99) })
    })
  })

  describe('recibido es lo que se quedó el negocio', () => {
    const cuadra = async (id: string, esperado: { received: number; remaining: number }) => {
      const { money } = await fichaDe(v, id, quien())
      expect(money).toMatchObject(esperado)
      const { recibido, falta } = await saldoDelEncargo(prisma, { id, venueId: v })
      expect([+recibido, +falta]).toEqual([esperado.received, esperado.remaining])
      return money!
    }

    it('un abono devuelto vuelve a deberse; devuelto de una pagada, ya no', async () => {
      const id = await encargo()
      const { money } = await abono(id, pedir(300, 1000))
      const devolver = (paymentId: string, amount: number) =>
        issueRefund({ ...DESDE_ENCARGOS, venueId: v, paymentId, amount, reason: 'RETURNED_GOODS', staffId })
      await devolver(money!.movements[0].id, 10_000)
      const debe = await cuadra(id, { received: 200, remaining: 800 })
      expect(debe.movements.map(m => [m.kind, m.amount, m.manual])).toEqual([
        ['REFUND', 100, false],
        ['PAYMENT', 300, true],
      ])

      const pagada = await abono(id, pedir(800, 800))
      await cuadra(id, { received: 1000, remaining: 0 })
      await devolver(pagada.money!.movements[0].id, 10_000)
      await cuadra(id, { received: 900, remaining: 0 })
    })

    it('un cobro de la terminal con propina, devuelto entero: $0, y no −$100', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const cuando = new Date()
      const mas = { processorData: {}, fundsFlow: 'AVOQADO_PROCESSED' } as const
      const cobro = { importe: 1000, propina: 100, metodo: 'CREDIT_CARD', cuando, mas } as const
      const cuenta = await cuentaDeEncargo(fila, { total: 1000, abonos: [cobro], pagadaEn: cuando })
      await mover(cuenta, -1000, new Date(), { tipAmount: -100, netAmount: -1100, method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED' })
      const { movements, accounts } = await cuadra(id, { received: 0, remaining: 0 })
      expect(movements.map(m => [m.kind, m.amount, m.tip, m.register, m.manual])).toEqual([
        ['REFUND', 1000, 100, null, false],
        ['PAYMENT', 1000, 100, null, false],
      ])
      expect(accounts).toMatchObject([{ total: 1000, remaining: 0, state: 'PAID' }])
    })

    it.each(COBROS_DE_60)('lo que entró por otra puerta también cuenta: %s', async (_, method, cobra) => {
      const id = await encargo()
      const { id: orderId } = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      await cobra({ venueId: v, staffId, orderId })
      expect((await cuadra(id, { received: 60, remaining: 940 })).movements).toMatchObject([{ amount: 60, method }])
      expect((await abono(id, pedir(940, 940))).money).toMatchObject({ received: 1000, remaining: 0 })
    })
  })

  describe('desde el asistente', () => {
    const mundo = mundoDelAsistente('abono-de-encargo', registerPaymentTools)
    it('contesta los mismos frenos en la vista previa, sin pedir el sí', async () => {
      const { venueId } = mundo.m
      await ajustar(venueId)
      const id = await encargo(1000, { venueId })
      const { id: orderId } = await conEncargo(venueId, id, { conCuenta: true }, abrirCuentaEnTx)
      const registrar = (amount: number) =>
        mundo.c.call('record_manual_payment', { venueId, orderId, amount, method: 'cash', idempotencyKey: randomUUID() })
      expect(await registrar(999.99)).toEqual({ ok: false, error: 'Con eso faltaría $0.01. Anota $1,000.00.' })
      expect(await registrar(1000.01)).toEqual({ ok: false, error: 'Es más de lo que falta. Anota $1,000.00 o menos.' })
      const vista = await registrar(300)
      expect(vista).toMatchObject({ requiresConfirmation: true })
      await prisma.order.update({ where: { id: orderId }, data: { terminalRequestedAt: new Date() } })
      const espera = { ok: false, error: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para anotar un abono.' }
      expect(await registrar(300)).toEqual(espera)
      const si = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
      expect(await mundo.c.call('record_manual_payment', si)).toEqual(espera)
    })
    afterEach(async () => {
      const { venueId } = mundo.m
      await prisma.order.deleteMany({ where: { venueId } })
      await prisma.workOrder.deleteMany({ where: { venueId } })
    })
  })
})
