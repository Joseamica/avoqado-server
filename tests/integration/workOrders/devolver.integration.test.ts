import { randomUUID } from 'crypto'
import { Prisma, type PaymentMethod } from '@prisma/client'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { permisoDeReembolsoSegunElCobro } from '@/middlewares/permisoDeReembolso.middleware'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import * as nucleo from '@/services/dashboard/refund.dashboard.service'
import { previewRefund, refundPayment } from '@/services/dashboard/reembolsoEnVariosCobros.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import type { EntradaDelReembolso } from '@/services/shared/destinoDelReembolso'
import { ventaTieneReembolso } from '@/services/shared/ligaDeClienteEnVenta'
import { quitarPuntosPorReembolso } from '@/services/shared/puntosAlReembolsar'
import { issuePosRefund } from '@/services/storeCredit/storeCreditRefund.service'
import { marcarDevolucionEnTerminal, olvidarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo, type Actor } from '@/services/workOrders/candado'
import { cerrarSinCobroEnTx, dejarEnCeroEnTx, reescribirCuentaEnTx } from '@/services/workOrders/contenido'
import { abrirAdicionalEnTx, abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import { formasDeRegresar } from '@/services/workOrders/formasDeRegresar'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import { reverseStampForOrder } from '@/services/wallet/stampLedger.service'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, cuentaDeEncargo, escenarioDeEncargos, mover, pieza } from '../../__helpers__/encargos'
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

const ZONA = 'America/Mexico_City'
const D = (n: number) => new Prisma.Decimal(n)
type Pedido = Partial<Parameters<typeof regresarDinero>[3]>

/** Encargos, bloque 1a-3a, tarea 4: regresar dinero desde la ficha, y que las demás puertas manden ahí. */
describe('Encargos: regresar dinero', () => {
  const { sucursal, persona, cliente, ajustar, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(async () => {
    await limpiarNegocioDePrueba(v)
    await prisma.cashDrawerSession.deleteMany({ where: { venueId: v } })
    await prisma.shift.deleteMany({ where: { venueId: v } })
    await prisma.cashRegister.deleteMany({ where: { venueId: v } })
  })
  afterAll(limpiar)

  const quien = (mas: Partial<Actor> = {}): Actor => ({ staffId, verCostos: false, verLiga: false, sacarEfectivo: true, ...mas })
  const encargo = async (total = 1000, venueId = v) => {
    const draft = borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId), { draft }), quien())
    await aprobar(id)
    return id
  }
  /** Anota un abono y contesta su id. */
  const abono = async (
    id: string,
    importe: number,
    falta: number,
    method: 'CASH' | 'BANK_TRANSFER' | 'CREDIT_CARD' = 'BANK_TRANSFER',
    mas = {},
  ) => {
    const pesos = { amount: D(importe), expectedRemaining: D(falta) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method, ...pesos, ...mas }, quien())).money!.movements[0].id
  }
  const pedir = (seen: number, amount: number, mas: Pedido = {}) => ({
    moneyKey: randomUUID(),
    seenRefundable: D(seen),
    amount: D(amount),
    how: 'SAME' as const,
    ...mas,
  })
  const regresar = (id: string, paymentId: string, seen: number, amount: number, mas: Pedido = {}, actor = quien()) =>
    regresarDinero(v, id, paymentId, pedir(seen, amount, mas), actor)
  /** Un encargo de $1,000 con un cobro de la terminal: $1,000 y $100 de propina. */
  const cobradoEnLaTerminal = async (venueId = v) => {
    const id = await encargo(1000, venueId)
    const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const mas = { processorData: {}, fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV' } as const
    const cobro = { importe: 1000, propina: 100, metodo: 'CREDIT_CARD', cuando: new Date(), mas } as const
    const { id: orderId } = await cuentaDeEncargo(fila, { total: 1000, abonos: [cobro], pagadaEn: new Date() })
    return { id, orderId, paymentId: (await prisma.payment.findFirstOrThrow({ where: { orderId } })).id }
  }
  const enLaTerminal = (paymentId: string, pesos: number, tipRefundCents?: number) =>
    recordRefund(
      v,
      {
        venueId: v,
        originalPaymentId: paymentId,
        amount: pesos * 100,
        tipRefundCents,
        reason: 'CUSTOMER_REQUEST',
        authorizationNumber: '123456',
        referenceNumber: randomUUID(),
        isPartialRefund: false,
        currency: 'MXN',
      },
      staffId,
    )
  const devoluciones = (workOrderId: string) =>
    prisma.payment.findMany({ where: { order: { workOrderId }, type: 'REFUND' }, orderBy: { createdAt: 'asc' } })
  const delHistorial = async (id: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action === 'WORK_ORDER_REFUNDED').map(e => e.data)
  const resumenDeHoy = async () => {
    const hoy = hoyDeNegocio(ZONA)
    const { summary: s } = await getSalesSummary(v, {
      startDate: inicioDelDiaDeNegocio(hoy, ZONA).toISOString(),
      endDate: finDelDiaDeNegocio(hoy, ZONA).toISOString(),
      timezone: ZONA,
      diaDeNegocio: true,
      includePrepaid: true,
    })
    return { abonos: s.workOrderPayments, neto: s.totalCollected, ventas: s.netSales, reembolsos: s.refunds }
  }
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }

  const extra = async (name = 'Barra') => (await prisma.cashRegister.create({ data: { venueId: v, name } })).id
  /** Una caja abierta, con su turno; `null` es la principal. */
  const abierta = async (cashRegisterId: string | null) => {
    const desde = new Date(Date.now() - 60 * 60_000)
    const { id: shiftId } = await prisma.shift.create({ data: { venueId: v, staffId, startTime: desde, cashRegisterId } })
    const caja = { venueId: v, cashRegisterId, shiftId, openedByStaffId: staffId, openedByName: 'Lupita' }
    const { id } = await prisma.cashDrawerSession.create({ data: { ...caja, openedAt: desde, startingAmount: D(500) } })
    return { id, shiftId }
  }

  describe('vuelve a deberse sólo cuando toca', () => {
    it('$300 de un abono de $500, con la cuenta sin cerrar: faltan $300 más, y el Resumen de hoy los resta de los abonos', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      expect(await resumenDeHoy()).toEqual({ abonos: 500, neto: 0, ventas: 0, reembolsos: 0 })
      const { money, version } = await regresar(id, cobro, 500, 300)
      expect(money).toMatchObject({ received: 200, remaining: 800, accounts: [{ state: 'OPEN', remaining: 800 }] })
      expect(money!.movements).toMatchObject([
        { kind: 'REFUND', amount: 300, tip: 0, method: 'BANK_TRANSFER', register: null },
        { id: cobro },
      ])
      expect(version).toBe(2) // no lo cambió nadie: quien tenía la ficha abierta puede seguir
      expect(await resumenDeHoy()).toEqual({ abonos: 200, neto: 0, ventas: 0, reembolsos: 0 })
      expect(await delHistorial(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, amount: 300, method: 'BANK_TRANSFER', reopened: true }])
      // Y lo que se volvió a deber se vuelve a cobrar.
      await abono(id, 800, 800)
      expect((await fichaDe(v, id, quien())).money).toMatchObject({ received: 1000, remaining: 0, accounts: [{ state: 'PAID' }] })
    })

    it('ya pagada: se resta de las ventas de hoy y no vuelve a deberse', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      const { money } = await regresar(id, cobro, 1000, 300)
      expect(money).toMatchObject({ received: 700, remaining: 0, accounts: [{ state: 'PAID', remaining: 0 }] })
      expect(await resumenDeHoy()).toEqual({ abonos: 0, neto: 700, ventas: 700, reembolsos: 300 })
      expect(await delHistorial(id)).toMatchObject([{ amount: 300, reopened: false }])
    })

    describe('ya entregado', () => {
      const entregado = async (pagado: number) => {
        const id = await encargo()
        const cobro = await abono(id, pagado, 1000)
        await prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: new Date() } })
        return { id, cobro }
      }
      const comoQuedo = async (id: string) => {
        const { creditDueOn, orders } = await prisma.workOrder.findUniqueOrThrow({ where: { id }, include: { orders: true } })
        return { creditDueOn, payLater: orders[0].payLater }
      }

      it('si vuelve a deberse pide el día en que lo paga, y queda como cuenta por cobrar', async () => {
        const { id, cobro } = await entregado(500)
        const mal = { statusCode: 400, code: 'WORK_ORDER_DUE_ON' }
        await sinEscribir(() => regresar(id, cobro, 500, 300), { ...mal, message: 'Escoge qué día te lo paga.' })
        const ayer = '2026-01-15'
        await sinEscribir(() => regresar(id, cobro, 500, 300, { dueOn: ayer }), {
          ...mal,
          message: 'Ese día ya pasó. Escoge hoy o uno después.',
        })
        await regresar(id, cobro, 500, 300, { dueOn: '2099-03-01' })
        expect(await comoQuedo(id)).toEqual({ creditDueOn: new Date('2099-03-01T00:00:00.000Z'), payLater: true })
        expect(await delHistorial(id)).toMatchObject([{ amount: 300, reopened: true, dueOn: '2099-03-01' }])
      })

      it('si no vuelve a deberse, el día ni se pide ni se guarda', async () => {
        const { id, cobro } = await entregado(1000)
        await regresar(id, cobro, 1000, 300)
        await regresar(id, cobro, 700, 300, { dueOn: '2099-03-01' })
        expect(await comoQuedo(id)).toEqual({ creditDueOn: null, payLater: false })
        expect((await delHistorial(id)).map(d => 'dueOn' in d)).toEqual([false, false])
      })
    })

    describe('cancelado', () => {
      const cancelar = (id: string) => prisma.workOrder.update({ where: { id }, data: { status: 'CANCELLED' } })

      it('de lo que se quedó el negocio se regresan $100: salen de la caja escogida, se restan hoy y nadie los vuelve a deber', async () => {
        const id = await encargo()
        const cobro = await abono(id, 500, 1000)
        await regresar(id, cobro, 500, 300)
        await conEncargo(v, id, { conCuenta: true }, async (tx, e, cuenta) => {
          const renglon = {
            productName: 'Cancelación',
            quantity: 1,
            unitPrice: D(200),
            total: D(200),
            satProductKey: null,
            satUnitKey: null,
          }
          await reescribirCuentaEnTx(tx, cuenta!, { renglones: [{ ...renglon, ivaTratamiento: e.ivaTratamiento as 'IVA_16' }] })
          await cerrarSinCobroEnTx(tx, cuenta!, { staffId, conEfectos: false })
        })
        await cancelar(id)
        await abierta(null)
        const barra = await extra()
        const suya = await abierta(barra)

        const { money } = await regresar(id, cobro, 200, 100, { how: 'CASH', cashRegister: barra })
        expect(money).toMatchObject({ received: 100, remaining: 0, accounts: [{ state: 'PAID', remaining: 0 }] })
        expect(money!.movements[0]).toMatchObject({ amount: 100, method: 'CASH', register: 'Barra' })
        expect(await resumenDeHoy()).toMatchObject({ ventas: 100, neto: 100, reembolsos: 100 })
        expect(await prisma.cashDrawerEvent.findMany({ where: { venueId: v } })).toMatchObject([{ sessionId: suya.id, amount: D(100) }])
      })

      it('si ya estaba pagado completo, igual', async () => {
        const id = await encargo()
        const cobro = await abono(id, 1000, 1000)
        await cancelar(id)
        expect((await regresar(id, cobro, 1000, 400)).money).toMatchObject({ received: 600, remaining: 0 })
        expect(await resumenDeHoy()).toMatchObject({ ventas: 600, reembolsos: 400 })
      })

      it('un cobro de la terminal que llegó después de cancelar en $0 se puede regresar', async () => {
        const id = await encargo()
        const cuenta = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
        await conEncargo(v, id, { conCuenta: true }, (tx, e, suya) => dejarEnCeroEnTx(tx, e, suya!, 'Encargo cancelado'))
        await cancelar(id)
        const tarjeta = { method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV', processorData: {} } as const
        const { id: tarde } = await mover(cuenta, 250, new Date(), tarjeta)
        expect((await regresar(id, tarde, 250, 250)).money).toMatchObject({ received: 0, remaining: 0, accounts: [{ state: 'VOID' }] })
      })
    })
  })

  it('primero sale la venta: de $1,000 con $100 de propina, $1,000 no tocan la propina y «Recibido» baja $1,000', async () => {
    const { id, paymentId } = await cobradoEnLaTerminal()
    const { money } = await regresar(id, paymentId, 1100, 1000)
    expect(money).toMatchObject({ received: 0, remaining: 0, accounts: [{ state: 'PAID', remaining: 0 }] })
    expect(money!.movements[0]).toMatchObject({ kind: 'REFUND', amount: 1000, tip: 0, method: 'CREDIT_CARD', register: null })
    // Lo que queda es su propina; ya no queda venta.
    expect((await regresar(id, paymentId, 100, 100)).money!.movements[0]).toMatchObject({ amount: 0, tip: 100 })

    const entero = await cobradoEnLaTerminal()
    const todo = await regresar(entero.id, entero.paymentId, 1100, 1100)
    expect(todo.money).toMatchObject({ received: 0, remaining: 0 })
    expect(todo.money!.movements[0]).toMatchObject({ amount: 1000, tip: 100 })
    expect(await delHistorial(entero.id)).toMatchObject([{ amount: 1100, reopened: false }])
  })

  it('después de que la terminal regresó una parte en proporción, primero sale la venta que queda', async () => {
    const { id, paymentId } = await cobradoEnLaTerminal()
    await enLaTerminal(paymentId, 550)
    const [suya] = await devoluciones(id)
    const queda = 1000 + Number(suya.amount)
    const { money } = await regresar(id, paymentId, 550, queda)
    expect(money!.movements[0]).toMatchObject({ amount: queda, tip: 0 })
    expect(money).toMatchObject({ received: 0 })
  })

  describe('de dónde sale', () => {
    /** Un abono de cada forma, con dos cajas abiertas: entró a la principal. */
    const conDosCajas = async (method: 'CASH' | 'BANK_TRANSFER' | 'CREDIT_CARD') => {
      const barra = await extra()
      const cajas = { 'Caja principal': { ...(await abierta(null)), pide: 'PRINCIPAL' }, Barra: { ...(await abierta(barra)), pide: barra } }
      const id = await encargo()
      const cobro = await abono(id, 500, 1000, method, method === 'CASH' ? { cashRegister: 'PRINCIPAL' } : {})
      return { id, cobro, cajas }
    }
    const DESDE = (['CASH', 'BANK_TRANSFER'] as const).flatMap(m => (['Barra', 'Caja principal'] as const).map(c => [m, c] as const))

    it.each(DESDE)('un abono %s se regresa en efectivo: sale de «%s», la que se escogió, y de su turno', async (method, name) => {
      const { id, cobro, cajas } = await conDosCajas(method)
      const suya = cajas[name]
      const otra = cajas[name === 'Barra' ? 'Caja principal' : 'Barra']
      const antes = await fotoQuieta()
      const { money } = await regresar(id, cobro, 500, 300, { how: 'CASH', cashRegister: suya.pide })
      const cambios = loQueCambio(antes, await fotoQuieta())
      const [fila] = await devoluciones(id)
      expect(fila).toMatchObject({ method: 'CASH', shiftId: suya.shiftId, cashRegisterId: name === 'Barra' ? suya.pide : null })
      const eventos = cambios.filter(c => c.tabla === 'CashDrawerEvent').map(c => c.despues)
      expect(eventos).toMatchObject([{ sessionId: suya.id, type: 'PAY_OUT', amount: 300 }])
      expect(cambios.some(c => c.fila.id === otra.id || c.fila.id === otra.shiftId)).toBe(false)
      expect(money!.movements[0]).toMatchObject({ kind: 'REFUND', method: 'CASH', register: name })
      expect(await delHistorial(id)).toMatchObject([{ amount: 300, method: 'CASH', register: name }])
    })

    it.each([
      ['por transferencia', 'BANK_TRANSFER', 'BANK_TRANSFER'],
      ['por transferencia, aunque entró en efectivo', 'CASH', 'BANK_TRANSFER'],
      ['a la misma tarjeta de otra terminal', 'CREDIT_CARD', 'SAME'],
    ] as const)('%s no sale de ninguna, aunque venga una escogida', async (_, method, how) => {
      const { id, cobro, cajas } = await conDosCajas(method)
      const antes = await fotoQuieta()
      const { money } = await regresar(id, cobro, 500, 300, { how, cashRegister: cajas.Barra.pide })
      const tablas = loQueCambio(antes, await fotoQuieta()).map(c => c.tabla)
      expect(tablas).not.toEqual(expect.arrayContaining(['CashDrawerEvent']))
      expect(money!.movements[0]).toMatchObject({ method: how === 'SAME' ? method : how, register: null })
      expect((await delHistorial(id))[0]).not.toHaveProperty('register')
      const [fila] = await devoluciones(id)
      expect([fila.cashRegisterId, fila.shiftId === cajas.Barra.shiftId]).toEqual([null, false])
    })

    it('la escogida tiene que estar abierta', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const mal = { statusCode: 400, code: 'WORK_ORDER_REGISTER' }
      const de = (cashRegister: string) => () => regresar(id, cobro, 500, 300, { how: 'CASH', cashRegister })
      await sinEscribir(de('PRINCIPAL'), { ...mal, message: 'Abre la caja en el punto de venta para regresar efectivo.' })
      await abierta(null)
      const cerrada = await extra()
      await sinEscribir(de(cerrada), { ...mal, message: 'Esa caja no está abierta. Escoge otra.' })
      await regresar(id, cobro, 500, 300, { how: 'BANK_TRANSFER', cashRegister: cerrada }) // por transferencia no importa
    })

    it('sin escogerla, sale de donde salía: la principal abierta', async () => {
      const { id, cobro, cajas } = await conDosCajas('CASH')
      expect((await regresar(id, cobro, 500, 300, { how: 'CASH' })).money!.movements[0]).toMatchObject({ register: 'Caja principal' })
      const salidas = await prisma.cashDrawerEvent.findMany({ where: { venueId: v, type: 'PAY_OUT' } })
      expect(salidas).toMatchObject([{ sessionId: cajas['Caja principal'].id }])
    })
  })

  describe('cómo se puede', () => {
    const SIN_PERMISO = { statusCode: 403, code: 'REFUND_NEEDS_REFUND_TO_CASH' }
    const ESA_NO = { statusCode: 400, code: 'NO_ADMITIDO_EN_ESTA_ENTRADA' }
    const deLaTerminal = { method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV', processorData: {} } as const

    it.each<[string, PaymentMethod, Partial<Prisma.PaymentUncheckedCreateInput>, boolean, string[]]>([
      ['en efectivo', 'CASH', {}, true, ['CASH', 'BANK_TRANSFER']],
      ['en efectivo, sin el permiso', 'CASH', {}, false, ['CASH', 'BANK_TRANSFER']],
      ['por transferencia', 'BANK_TRANSFER', {}, true, ['CASH', 'BANK_TRANSFER']],
      ['por transferencia, sin el permiso', 'BANK_TRANSFER', {}, false, ['BANK_TRANSFER']],
      ['con tarjeta de otra terminal', 'CREDIT_CARD', {}, true, ['SAME']],
      ['con la terminal de Avoqado', 'CREDIT_CARD', deLaTerminal, true, ['SAME']],
      ['con la terminal de Avoqado, sin el permiso', 'CREDIT_CARD', deLaTerminal, false, ['SAME']],
      ['de otra forma', 'OTHER', {}, false, ['BANK_TRANSFER', 'SAME']],
      [
        'con un vale de papel, que entra al cajón',
        'OTHER',
        { tenderCountsAsCash: true, fundsFlow: 'CASH_DRAWER' },
        false,
        ['CASH', 'BANK_TRANSFER'],
      ],
    ])('un abono %s: las que enseña la ficha son las que se aceptan', async (_, method, mas, sacarEfectivo, formas) => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const cuenta = await cuentaDeEncargo(fila, { total: 1000, abonos: [{ importe: 500, cuando: new Date(), metodo: method, mas }] })
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: cuenta.id } })
      expect(formasDeRegresar(cobro, sacarEfectivo)).toEqual(formas)

      let quedan = 500
      for (const how of ['CASH', 'BANK_TRANSFER', 'SAME'] as const) {
        const p = pedir(quedan, 50, { how })
        const pedida = () => regresarDinero(v, id, cobro.id, p, quien({ sacarEfectivo }))
        // «Igual que pagó» siempre se acepta; no se enseña si ya está por su nombre.
        if (formas.includes(how) || how === 'SAME') {
          const suya = how === 'SAME' || (how === 'CASH' && mas.tenderCountsAsCash)
          const { money } = await pedida()
          expect(money!.movements[0]).toMatchObject({ amount: 50, method: suya ? method : how })
          expect((await pedida()).money).toEqual(money) // con su llave, la misma
          quedan -= 50
        } else await sinEscribir(pedida, method === 'CREDIT_CARD' ? ESA_NO : SIN_PERMISO)
      }
    })
  })

  describe('nunca dos veces ni más de lo que se ve', () => {
    it('con otra llave y la misma cifra a la vista: entra una y la otra recibe 409', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      await regresar(id, cobro, 500, 200)
      await sinEscribir(() => regresar(id, cobro, 500, 200), CAMBIO)
      expect((await fichaDe(v, id, quien())).money).toMatchObject({ received: 300 })
    })

    it('dos a la vez: entra una y la otra recibe 409', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const [una, otra] = await cruzar(
        prisma,
        () => regresar(id, cobro, 500, 200).then(f => f.money!.received),
        () => regresar(id, cobro, 500, 200).catch(e => e.code),
        /WITH RECURSIVE/,
      )
      expect([una, otra]).toEqual([300, 'WORK_ORDER_CHANGED'])
      expect(await devoluciones(id)).toHaveLength(1)
    })

    it('más de lo que queda: dice cuánto sí', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      await sinEscribir(() => regresar(id, cobro, 500, 500.01), {
        statusCode: 400,
        code: 'WORK_ORDER_AMOUNT',
        message: 'De este abono puedes regresar $500.00 o menos.',
        details: { suggested: 500 },
      })
    })

    it('la misma llave: una sola devolución, y contesta la ficha de ahora; a la vez, también', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const p = pedir(500, 200)
      const igual = () => regresarDinero(v, id, cobro, p, quien())
      const [una, otra] = await cruzar(prisma, igual, igual, /WITH RECURSIVE/)
      expect([una, otra].map(f => f.money!.received)).toEqual([300, 300])
      const antes = await fotoQuieta()
      expect(await igual()).toEqual(otra)
      await prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED' } })
      expect(await igual()).toMatchObject({ status: 'DELIVERED', money: { received: 300 } }) // sin pedir el día: ya estaba hecha
      expect(loQueCambio(antes, await fotoQuieta()).map(c => c.tabla)).toEqual(['WorkOrder'])
      expect([(await devoluciones(id)).length, (await delHistorial(id)).length]).toEqual([1, 1])
    })

    it('la misma llave con otro importe, otra forma, otro abono u otro encargo: 409', async () => {
      const [id, ajeno] = [await encargo(), await encargo()]
      const [cobro, otro, deAjeno] = [await abono(id, 300, 1000), await abono(id, 300, 700), await abono(ajeno, 300, 1000)]
      const p = pedir(300, 200)
      await regresarDinero(v, id, cobro, p, quien())
      const USADA = { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' }
      const con = (mas: Pedido, de = cobro, suyo = id) => sinEscribir(() => regresarDinero(v, suyo, de, { ...p, ...mas }, quien()), USADA)
      await con({ amount: D(100) })
      await con({ how: 'CASH' })
      await con({}, otro)
      await con({}, deAjeno, ajeno)
    })

    it('el abono tiene que ser de ese encargo', async () => {
      const [id, ajeno] = [await encargo(), await encargo()]
      const deAjeno = await abono(ajeno, 300, 1000)
      const NO_ESTA = { statusCode: 404, message: 'No encontramos ese abono en este encargo.' }
      await sinEscribir(() => regresar(id, deAjeno, 300, 100), NO_ESTA)
      await sinEscribir(() => regresarDinero('otra-sucursal', ajeno, deAjeno, pedir(300, 100), quien()), NO_ESTA)
      await regresar(ajeno, deAjeno, 300, 100)
      const [devolucion] = await devoluciones(ajeno)
      await sinEscribir(() => regresar(ajeno, devolucion.id, 100, 100), NO_ESTA)
    })

    it('mientras la terminal devuelve un cobro de la misma cuenta, espera: no sale dos veces', async () => {
      const { id, paymentId } = await cobradoEnLaTerminal()
      marcarDevolucionEnTerminal(paymentId)
      await sinEscribir(() => regresar(id, paymentId, 1100, 100), { statusCode: 409, code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
      olvidarDevolucionEnTerminal(paymentId)
      expect((await regresar(id, paymentId, 1100, 100)).money).toMatchObject({ received: 900 })
    })

    it('si la base no deja guardarlo ni repitiéndolo, lo dice en llano y con la misma llave se vuelve a intentar', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const choque = new Prisma.PrismaClientKnownRequestError('choque', { code: 'P2034', clientVersion: 'x' })
      const espia = jest.spyOn(nucleo, 'issueRefund').mockRejectedValueOnce(choque)
      const p = pedir(500, 200)
      const intento = () => regresarDinero(v, id, cobro, p, quien())
      await expect(intento()).rejects.toMatchObject({ statusCode: 409, message: 'No se pudo anotar. Vuelve a intentarlo.' })
      espia.mockRestore()
      expect((await intento()).money).toMatchObject({ received: 300 })
    })

    it.each(['principal', 'Adicional'])(
      'dos cruzadas, una de la principal y otra del Adicional, no se traban: primero la %s',
      async cual => {
        const id = await encargo()
        const deLaPrincipal = await abono(id, 1000, 1000)
        const deMas = { monto: D(400), motivo: 'Grabado', creadaPor: null }
        await conEncargo(v, id, { conCuenta: true }, (tx, e, cuenta) => abrirAdicionalEnTx(tx, e, cuenta, deMas))
        const delAdicional = await abono(id, 300, 400)
        const principal = () => regresar(id, deLaPrincipal, 1000, 100)
        const adicional = () => regresar(id, delAdicional, 300, 100)
        const [primero, segundo] = cual === 'principal' ? [principal, adicional] : [adicional, principal]
        await cruzar(prisma, primero, segundo, /WITH RECURSIVE/)
        const { money } = await fichaDe(v, id, quien())
        expect(money).toMatchObject({ received: 1100, remaining: 200 })
        expect((await devoluciones(id)).map(d => Number(d.reopenedAmount ?? 0)).sort()).toEqual([0, 100])
      },
    )

    it('si la cuenta sin cerrar cambia mientras se toma, se repite y queda una sola', async () => {
      const id = await encargo()
      const deLaPrincipal = await abono(id, 1000, 1000)
      const abrir = () =>
        conEncargo(v, id, { conCuenta: true }, (tx, e, cuenta) =>
          abrirAdicionalEnTx(tx, e, cuenta, { monto: D(400), motivo: 'Grabado', creadaPor: null }),
        )
      const [, ficha] = await cruzar(prisma, abrir, () => regresar(id, deLaPrincipal, 1000, 100), /"WorkOrder"/)
      expect(ficha.money).toMatchObject({ received: 900, remaining: 400 })
      expect(await devoluciones(id)).toHaveLength(1)
    })
  })

  describe('la lealtad', () => {
    const premios = async (id: string) => {
      const { customerId } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const { loyaltyPoints } = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
      const sellos = (type: 'EARN' | 'REVERSAL') => prisma.stampEvent.count({ where: { venueId: v, type: type as never } })
      return { puntos: loyaltyPoints, sellos: (await sellos('EARN')) - (await sellos('REVERSAL')) }
    }
    beforeEach(async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 0 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
    })

    it.each(['antes', 'después'])(
      'un abono devuelto y vuelto a pagar da sus puntos y su sello una vez, al liquidar; quitarlos corre %s',
      async cuando => {
        const id = await encargo()
        await regresar(id, await abono(id, 300, 1000), 300, 300)
        const [{ id: devuelto }] = await devoluciones(id)
        if (cuando === 'antes') await quitarPuntosPorReembolso(v, devuelto)
        expect(await premios(id)).toEqual({ puntos: 0, sellos: 0 })
        await abono(id, 1000, 1000)
        if (cuando === 'después') await quitarPuntosPorReembolso(v, devuelto)
        expect(await premios(id)).toEqual({ puntos: 1000, sellos: 1 })
      },
    )

    it.each(['la venta y luego la propina', 'sólo la propina'])(
      'si de un abono se regresa %s y se vuelve a pagar, da sus puntos y su sello una vez',
      async cual => {
        const id = await encargo()
        await abono(id, 200, 1000)
        const { id: orderId } = await prisma.order.findFirstOrThrow({ where: { workOrderId: id } })
        await createManualPayment(v, staffId, { orderId, amount: '500', tipAmount: '50', method: 'CREDIT_CARD', source: 'POS' })
        const { id: cobro } = await prisma.payment.findFirstOrThrow({ where: { orderId, tipAmount: 50 } })
        const todo = cual !== 'sólo la propina'
        if (todo) await regresar(id, cobro, 550, 500)
        // De la ficha primero sale la venta; la propina sola sólo la puede devolver la terminal.
        if (todo) await regresar(id, cobro, 50, 50)
        else await enLaTerminal(cobro, 50, 5_000)
        const ultima = (await devoluciones(id)).at(-1)!
        expect([ultima.amount, ultima.reopenedAmount, ultima.reopenedTipAmount].map(Number)).toEqual([0, 0, 50])
        await abono(id, todo ? 800 : 300, todo ? 800 : 300)
        // Lo que se encoló al devolver puede correr después de pagarse.
        for (const { id: devuelto } of await devoluciones(id)) await quitarPuntosPorReembolso(v, devuelto)
        await reverseStampForOrder(v, orderId)
        expect(await premios(id)).toEqual({ puntos: 1000, sellos: 1 })
      },
    )

    it('lo que se regresa ya pagado sí se los quita', async () => {
      const id = await encargo()
      await regresar(id, await abono(id, 1000, 1000), 1000, 400)
      await quitarPuntosPorReembolso(v, (await devoluciones(id))[0].id)
      expect(await premios(id)).toMatchObject({ puntos: 600 })
    })
  })

  describe('las demás puertas', () => {
    const A_ENCARGOS = {
      statusCode: 400,
      code: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
      message: 'Este cobro es de un encargo: se devuelve en Encargos, en E-0001.',
    }
    const conProductos = async (cobro: string, orderId: string) => {
      const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
      return { cobro, items: [{ orderItemId, quantity: 1 }] }
    }
    const conAbono = async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const { orderId } = await prisma.payment.findUniqueOrThrow({ where: { id: cobro } })
      return { id, ...(await conProductos(cobro, orderId!)) }
    }

    it('ni Pagos ni el punto de venta lo devuelven, por importe, por producto o repartido', async () => {
      const { id, cobro, items } = await conAbono()
      const otro = await abono(id, 500, 500)
      const de = { venueId: v, paymentId: cobro, reason: 'RETURNED_GOODS', staffId } as const
      const parts = [cobro, otro].map(paymentId => ({ paymentId, saleCents: 50_000, tipCents: 0 }))
      await sinEscribir(() => nucleo.issueRefund({ ...de, amount: 10_000 }), A_ENCARGOS)
      await sinEscribir(() => nucleo.issueRefund({ ...de, items }), A_ENCARGOS)
      await sinEscribir(() => issuePosRefund({ ...de, amount: 10_000, refundMethod: 'CASH' }), A_ENCARGOS)
      // Un cuerpo HTTP no puede decir que viene de Encargos: lo que lo dice es una función.
      const copiado = JSON.parse(JSON.stringify({ encargo: { alTerminar: 'sí' } }))
      await sinEscribir(() => nucleo.issueRefund({ ...de, amount: 10_000, ...copiado }), A_ENCARGOS)
      await sinEscribir(() => refundPayment({ ...de, items, parts, idempotencyKey: randomUUID() }), A_ENCARGOS)
    })

    it.each([
      ['que todavía debe', () => conAbono()],
      ['pagado en la terminal', () => cobradoEnLaTerminal().then(({ paymentId, orderId }) => conProductos(paymentId, orderId))],
    ])('la vista previa de Pagos y del punto de venta ya lo dice: un encargo %s', async (_cual, sembrar) => {
      const { cobro: paymentId, items } = await sembrar()
      await sinEscribir(() => previewRefund({ venueId: v, paymentId, items }), A_ENCARGOS)
      const aSaldo = { statusCode: 422, code: 'STORE_CREDIT_NOT_ALLOWED', message: A_ENCARGOS.message }
      await sinEscribir(() => previewRefund({ venueId: v, paymentId, items, toStoreCredit: true }), aSaldo)
    })

    it.each<[EntradaDelReembolso, number]>([
      ['PANEL', 400],
      ['POS', 400],
      ['TPV', 200],
    ])('la puerta de %s contesta antes de llegar a devolver', async (entrada, status) => {
      const { cobro } = await conAbono()
      const app = express()
      app.use(express.json())
      app.use((req: Request, _res: Response, next: NextFunction) => {
        Object.assign(req, { authContext: { userId: staffId, venueId: v, orgId: 'x', role: 'MANAGER' } })
        next()
      })
      const puerta = permisoDeReembolsoSegunElCobro({ paymentIdDe: req => req.params.paymentId, entrada })
      app.post('/venues/:venueId/payments/:paymentId/refund', puerta, (_req, res) => void res.json({ pasa: true }))
      app.use(
        (e: any, _req: Request, res: Response, _next: NextFunction) =>
          void res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code }),
      )
      const r = await request(app).post(`/venues/${v}/payments/${cobro}/refund`).send({ amount: 10_000, reason: 'OTHER' })
      expect([r.status, r.body]).toEqual([status, status === 200 ? { pasa: true } : { message: A_ENCARGOS.message, code: A_ENCARGOS.code }])
    })

    it('la terminal sí: el banco ya devolvió, se registra y vuelve a deberse', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const mas = { processorData: {}, fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV' } as const
      const { id: orderId } = await cuentaDeEncargo(fila, {
        total: 1000,
        abonos: [{ importe: 500, metodo: 'CREDIT_CARD', cuando: new Date(), mas }],
      })
      await enLaTerminal((await prisma.payment.findFirstOrThrow({ where: { orderId } })).id, 500)
      expect((await fichaDe(v, id, quien())).money).toMatchObject({ received: 0, remaining: 1000, movements: [{ kind: 'REFUND' }, {}] })
    })

    it('una venta normal se devuelve igual que siempre', async () => {
      const importes = { contratoDePrecio: 'IVA_INCLUIDO', subtotal: 900, taxAmount: 0, total: 900, remainingBalance: 900 } as const
      const { id: orderId } = await prisma.order.create({ data: { venueId: v, orderNumber: randomUUID(), ...importes } })
      await createManualPayment(v, staffId, { orderId, amount: '500', tipAmount: '0', method: 'CASH', source: 'POS' })
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId } })
      const r = await nucleo.issueRefund({ venueId: v, paymentId, amount: 10_000, reason: 'OTHER', staffId })
      expect(r).toMatchObject({ amount: 100, remainingRefundable: 400, status: 'COMPLETED' })
      // También para la lealtad: aunque esos $100 vuelvan a deberse, ahí sí cuentan como devolución.
      const { reopenedAmount } = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
      expect([Number(reopenedAmount), await ventaTieneReembolso(prisma, { venueId: v, orderId })]).toEqual([100, true])
    })
  })

  describe('desde el asistente', () => {
    const mundo = mundoDelAsistente('devolver-encargo', registerPaymentTools)
    const conAbonos = async (...importes: number[]) => {
      const { venueId } = mundo.m
      const id = await encargo(1000, venueId)
      let falta = 1000
      for (const amount of importes) {
        const abonado = { moneyKey: randomUUID(), method: 'BANK_TRANSFER', amount: D(amount), expectedRemaining: D(falta) } as const
        await abonar(venueId, id, abonado, quien())
        falta -= amount
      }
      const { id: paymentId, orderId } = await prisma.payment.findFirstOrThrow({ where: { venueId } })
      return { paymentId, orderId: orderId! }
    }
    it.each([
      ['pagado en dos abonos', () => conAbonos(300, 700)],
      ['que todavía debe', () => conAbonos(500)],
      ['pagado en la terminal', () => cobradoEnLaTerminal(mundo.m.venueId)],
    ])('un encargo %s: manda a Encargos sin pedir el sí', async (_cual, sembrar) => {
      const { venueId } = mundo.m
      await ajustar(venueId)
      const { paymentId, orderId } = await sembrar()
      const aEncargos = {
        ok: false,
        code: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
        error: 'Este cobro es de un encargo: se devuelve en Encargos, en E-0001.',
      }
      const de = { venueId, paymentId, reason: 'other', idempotencyKey: randomUUID() }
      expect(await mundo.c.call('issue_refund', { ...de, amount: 100 })).toEqual({ ...aEncargos, dondeIr: [] })
      const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
      const porProducto = { ...de, items: [{ orderItemId, quantity: 1 }] }
      expect(await mundo.c.call('refund_order_items', porProducto)).toEqual({ ...aEncargos, details: { dondeIr: [] } })
      expect(await prisma.payment.count({ where: { venueId, type: 'REFUND' } })).toBe(0)
    })
    afterEach(async () => {
      await limpiarNegocioDePrueba(mundo.m.venueId)
      await prisma.workOrder.deleteMany({ where: { venueId: mundo.m.venueId } })
    })
  })
})
