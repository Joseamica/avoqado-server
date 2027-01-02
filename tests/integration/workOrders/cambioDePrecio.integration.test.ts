import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { CERRADA_SIN_COBRO } from '@/services/shared/cuentaDeEncargo'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { cambiarLoRecibidoAntes } from '@/services/workOrders/cambioDePrecio'
import { conEncargo, type Actor } from '@/services/workOrders/candado'
import { aprobarPorLiga, aprobarPorPersonal, mandar } from '@/services/workOrders/cotizacion.service'
import { abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import { entregar, perdonar } from '@/services/workOrders/entregar.service'
import { historialDe } from '@/services/workOrders/historial.service'
import type { BorradorInput, CrearInput, RenglonInput } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import { diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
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
/** Al mediodía: de madrugada el día de negocio y el del calendario no son el mismo, y cada reporte usa el suyo. */
const haceDias = (n: number) =>
  new Date(+inicioDelDiaDeNegocio(diaDeNegocioDe(new Date(Date.now() - n * 24 * 60 * 60_000), ZONA), ZONA) + 8 * 60 * 60_000)

/** Encargos, bloque 1a-3a, tarea 8: cambiar el precio, la tasa y lo recibido antes de un encargo que ya tiene cuenta. */
describe('Encargos: cambiar lo acordado con dinero de por medio', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(() => limpiarNegocioDePrueba(v))
  afterAll(limpiar)

  const quien = (mas: Partial<Actor> = {}): Actor => ({ staffId, verCostos: false, verLiga: true, fiar: true, devolver: true, ...mas })
  const cotizacion = (total: number, mas: Partial<BorradorInput> = {}, lines: RenglonInput[] = []) =>
    borrador({ pieces: [pieza({ lines: lines.length ? lines : [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })], ...mas })
  const crear = async (total: number, mas: Partial<CrearInput> = {}, actor = quien()) =>
    (await crearEncargo(v, alta(await cliente(v), { draft: cotizacion(total), ...mas }), actor)).id

  const ficha = (id: string) => fichaDe(v, id, quien())
  const fila = (id: string) =>
    prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: {
        orders: { orderBy: { orderNumber: 'asc' }, include: { items: { orderBy: { sequence: 'asc' } } } },
        quotes: { orderBy: { number: 'desc' } },
      },
    })
  const version = async (id: string) => (await fila(id)).version
  const guarda = async (id: string, total: number, mas: Partial<BorradorInput> = {}, lines?: RenglonInput[]) =>
    guardarBorrador(v, id, { expectedVersion: await version(id), draft: cotizacion(total, mas, lines) }, quien())
  const manda = async (id: string) => mandar(v, id, await version(id), quien())
  const aprueba = async (id: string, actor = quien()) => {
    const { version: expectedVersion, quotes } = await fila(id)
    return aprobarPorPersonal(v, id, { expectedVersion, quoteNumber: quotes[0].number }, actor)
  }
  /** El cliente, desde su liga, la última que se le mandó. */
  const apruebaElCliente = async (id: string) => {
    const { publicToken, quotes } = await fila(id)
    return aprobarPorLiga(publicToken, { quoteNumber: quotes[0].number, name: 'Cliente Prueba' }, { ip: '203.0.113.7' })
  }
  /** Aprobado y sin cuenta. */
  const encargo = async (total = 1000, mas: Partial<CrearInput> = {}) => {
    const id = await crear(total, mas)
    await aprueba(id)
    return id
  }
  const abono = async (id: string, importe: number) => {
    const pesos = { amount: D(importe), expectedRemaining: D((await ficha(id)).money!.remaining) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())).money!.movements[0].id
  }
  const abonado = async (importe: number, total = 1000, mas: Partial<CrearInput> = {}) => {
    const id = await encargo(total, mas)
    await abono(id, importe)
    return id
  }
  const conPrecioNuevo = async (id: string, total: number, mas: Partial<BorradorInput> = {}) => {
    await guarda(id, total, mas)
    return aprueba(id)
  }
  const regresa = async (id: string, cobro: string, visto: number, importe: number) =>
    regresarDinero(
      v,
      id,
      cobro,
      { moneyKey: randomUUID(), seenRefundable: D(visto), amount: D(importe), how: 'SAME' },
      quien({ sacarEfectivo: true }),
    )
  const perdona = async (id: string, amount: number) =>
    perdonar(v, id, { expectedVersion: await version(id), amount: D(amount), reason: 'x' }, quien())
  const entrega = async (id: string) =>
    entregar(v, id, { expectedVersion: await version(id), expectedRemaining: D(0) }, quien({ fiar: false }))
  const antesDeAvoqado = async (id: string, amount: number) =>
    cambiarLoRecibidoAntes(v, id, { expectedVersion: await version(id), amount: D(amount) }, quien())
  /** La cuenta ya abierta y ningún cobro: el que se intentó falló. */
  const abrirSinCobrar = (id: string) => conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
  const esperandoEnLaTerminal = (id: string) =>
    prisma.order.updateMany({
      where: { workOrderId: id, paymentStatus: { notIn: ['PAID', 'REFUNDED'] } },
      data: { terminalRequestedAt: new Date() },
    })
  const delHistorial = async (id: string, action: string) => (await historialDe(v, id, 1, 50)).events.filter(e => e.action === action)

  /** De cada cuenta: folio, estado, total, lo que falta y sus renglones. */
  const cuentas = async (id: string) =>
    (await fila(id)).orders.map(o => ({
      folio: o.orderNumber,
      estado: o.paymentStatus,
      total: Number(o.total),
      falta: Number(o.remainingBalance),
      renglones: o.items.map(i => [i.productName, Number(i.total), i.ivaTratamiento]),
    }))
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const falla = (p: Promise<unknown>) => p.then(() => 'hecho').catch(e => e.code ?? e.message)

  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }
  const menosDeLoPagado = (message: string) => ({ statusCode: 409, code: 'WORK_ORDER_PRICE_BELOW_PAID', message })
  const YA_PAGADO = menosDeLoPagado(
    'Este encargo ya está pagado: su precio ya no baja. Si le vas a regresar dinero, hazlo en «Dinero» y quita este cambio.',
  )
  const CORRIGE_ANTES = menosDeLoPagado('Corrige primero lo recibido antes de usar Avoqado.')
  const QUE_LO_REVISE = menosDeLoPagado('El negocio tiene que revisar este cambio. Escríbele.')
  const importe = (message: string, suggested?: number) => ({
    ...{ statusCode: 400, code: 'WORK_ORDER_AMOUNT', message },
    ...(suggested !== undefined && { details: { suggested } }),
  })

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

  describe('el precio', () => {
    it('sube con abonos: la misma cuenta, con los renglones de la versión nueva', async () => {
      const id = await abonado(300)
      const [antes] = (await fila(id)).orders
      await guarda(id, 1200, {}, [
        { concept: 'Hechura', quantity: 2, unitPrice: 500 },
        { concept: 'Piedra', quantity: 1, unitPrice: 200 },
      ])
      expect(await cuentas(id)).toMatchObject([{ total: 1000, falta: 700 }]) // hasta que se apruebe todo sigue igual
      const { money, version: ahora } = await aprueba(id)
      expect(money).toMatchObject({ agreed: 1200, received: 300, remaining: 900 })
      expect(await cuentas(id)).toEqual([
        {
          ...{ folio: 'E-0001', estado: 'PARTIAL', total: 1200, falta: 900 },
          renglones: [
            ['Pieza · Hechura', 1000, 'IVA_16'],
            ['Pieza · Piedra', 200, 'IVA_16'],
          ],
        },
      ])
      const [despues] = (await fila(id)).orders
      expect([despues.id, despues.createdAt, Number(despues.paidAmount)]).toEqual([antes.id, antes.createdAt, 300])
      expect(ahora).toBe(4) // crear, aprobar, guardar y aprobar; el abono no la sube
    })

    it('igual, pero con otros renglones: la cuenta dice los nuevos', async () => {
      const id = await abonado(300)
      await guarda(id, 1000, {}, [{ concept: 'Otro trabajo', quantity: 1, unitPrice: 1000 }])
      await aprueba(id)
      expect(await cuentas(id)).toMatchObject([{ total: 1000, falta: 700, renglones: [['Pieza · Otro trabajo', 1000, 'IVA_16']] }])
    })

    it('baja dentro de lo que falta', async () => {
      const id = await abonado(300)
      expect((await conPrecioNuevo(id, 800)).money).toMatchObject({ agreed: 800, received: 300, remaining: 500 })
      expect(await cuentas(id)).toMatchObject([{ folio: 'E-0001', estado: 'PARTIAL', total: 800, falta: 500 }])
    })

    it('sube ya pagado: un Adicional por la diferencia, y la venta anterior no se toca', async () => {
      const id = await abonado(1000)
      const [venta] = (await fila(id)).orders
      expect((await conPrecioNuevo(id, 1200)).money).toMatchObject({ agreed: 1200, received: 1000, remaining: 200 })
      const { orders } = await fila(id)
      expect(orders[0]).toEqual(venta)
      expect(orders[1]).toMatchObject({ orderNumber: 'E-0001-2', createdById: staffId })
      expect((await cuentas(id))[1]).toMatchObject({
        ...{ estado: 'PENDING', total: 200, falta: 200 },
        renglones: [['Adicional de E-0001: ajuste de precio', 200, 'IVA_16']],
      })
    })

    const conLealtad = async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 1 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
    }

    it('baja justo a lo pagado, aprobado por el cliente desde su liga: es venta de hoy, sin persona, con sus puntos y su sello', async () => {
      await conLealtad()
      const id = await abonado(500)
      await abono(id, 300)
      await guarda(id, 800)
      await manda(id)
      await apruebaElCliente(id)

      const { orders, customerId } = await fila(id)
      expect(orders).toMatchObject([{ paymentStatus: 'PAID', status: 'COMPLETED', shiftId: null, loyaltyStaffId: null }])
      expect(orders[0].tags).toContain(CERRADA_SIN_COBRO)
      expect((await ficha(id)).money).toMatchObject({ received: 800, remaining: 0 })
      const hoy = await resumen(hoyDeNegocio(ZONA))
      expect([hoy.netSales, hoy.totalCollected, hoy.workOrderPayments]).toEqual([800, 800, 0])
      expect(await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).toMatchObject({ loyaltyPoints: 800, totalVisits: 1 })
      expect(await prisma.stampEvent.count({ where: { venueId: v } })).toBe(1)
      expect((await delHistorial(id, 'WORK_ORDER_APPROVED'))[0]).toMatchObject({
        by: 'Cliente',
        data: { via: 'LINK', name: 'Cliente Prueba' },
      })
      // Nadie la cobró hoy: ningún abono pasa a ser el que la liquidó.
      expect((await fetchPaymentsForExport(v, undefined, 50)).map(p => p.encargo)).toEqual(Array(2).fill('Abono de encargo E-0001'))

      // Repetir el toque contesta lo mismo y no da otro sello.
      await apruebaElCliente(id)
      expect(await prisma.stampEvent.count({ where: { venueId: v } })).toBe(1)
      expect(await entrega(id)).toMatchObject({ status: 'DELIVERED' })
    })

    it('baja justo a lo pagado, aprobado por el personal: la venta es de quien lo aprobó', async () => {
      await conLealtad()
      const id = await abonado(800)
      await conPrecioNuevo(id, 800)
      expect((await fila(id)).orders).toMatchObject([{ paymentStatus: 'PAID', shiftId: null, loyaltyStaffId: staffId }])
      expect(await prisma.stampEvent.count({ where: { venueId: v } })).toBe(1)
    })

    it('baja de lo pagado: guardarla sí; mandarla o aprobarla, 409', async () => {
      const id = await abonado(800)
      await guarda(id, 700)
      const devuelve = menosDeLoPagado('Ya recibiste $800.00. Devuelve $100.00 antes de bajar el precio.')
      await sinEscribir(() => manda(id), devuelve)
      await sinEscribir(() => aprueba(id), devuelve)
    })

    it('se manda bien, entra otro abono y el cliente aprueba: 409, y a él no se le habla de devolver', async () => {
      const id = await abonado(300)
      await guarda(id, 700)
      await manda(id)
      await abono(id, 500)
      await sinEscribir(() => apruebaElCliente(id), QUE_LO_REVISE)
      await sinEscribir(() => aprueba(id), menosDeLoPagado('Ya recibiste $800.00. Devuelve $100.00 antes de bajar el precio.'))
    })

    it('pagado, baja, regresa la diferencia y vuelve a mandar: el mismo 409; al quitar el cambio se entrega', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000)
      await guarda(id, 900)
      await sinEscribir(() => manda(id), YA_PAGADO)
      await sinEscribir(() => aprueba(id), YA_PAGADO)
      await regresa(id, cobro, 1000, 100)
      await sinEscribir(() => manda(id), YA_PAGADO)
      await quitarCambio(v, id, await version(id), quien())
      expect(await entrega(id)).toMatchObject({ status: 'DELIVERED', money: { agreed: 1000, received: 900, remaining: 0 } })
    })

    it('perdonado y baja: el mismo 409; al quitar el cambio se entrega', async () => {
      const id = await abonado(700)
      await perdona(id, 300)
      await guarda(id, 900)
      await sinEscribir(() => manda(id), YA_PAGADO)
      await sinEscribir(() => aprueba(id), YA_PAGADO)
      await quitarCambio(v, id, await version(id), quien())
      expect(await entrega(id)).toMatchObject({ status: 'DELIVERED', money: { agreed: 1000, received: 700, remaining: 0 } })
    })

    it('tras perdonar, «Ya recibiste» dice lo que entró, con lo de antes', async () => {
      const id = await abonado(600, 1000, { receivedBefore: 100 })
      await perdona(id, 300)
      await conPrecioNuevo(id, 1500)
      await abono(id, 300)
      await guarda(id, 1200)
      await sinEscribir(() => manda(id), menosDeLoPagado('Ya recibiste $1,000.00. Devuelve $100.00 antes de bajar el precio.'))
    })

    it('baja de lo recibido antes cuando ya no se puede corregir, pagado o con su abono regresado: no manda a corregirlo', async () => {
      const pagado = await abonado(700, 1000, { receivedBefore: 300 })
      const devuelto = await encargo(1000, { receivedBefore: 300 })
      await regresa(devuelto, await abono(devuelto, 200), 200, 200)
      for (const id of [pagado, devuelto]) {
        await guarda(id, 200)
        await sinEscribir(
          () => manda(id),
          menosDeLoPagado('El precio no puede ser menor que los $300.00 que recibiste antes de usar Avoqado.'),
        )
      }
    })

    it('esperando en la terminal: nadie lo aprueba, y al cliente se le dice que intente en unos minutos', async () => {
      const id = await abonado(300)
      await guarda(id, 1200)
      await manda(id)
      await esperandoEnLaTerminal(id)
      const espera = { statusCode: 409, code: 'WORK_ORDER_AT_TERMINAL' }
      await sinEscribir(() => apruebaElCliente(id), { ...espera, message: 'Te están cobrando este encargo. Intenta en unos minutos.' })
      await sinEscribir(() => aprueba(id), {
        ...espera,
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para aprobar el cambio.',
      })
      // Ya aprobada, repetir el toque contesta igual aunque lo estén cobrando.
      await prisma.order.updateMany({ where: { workOrderId: id }, data: { terminalRequestedAt: null } })
      await apruebaElCliente(id)
      await esperandoEnLaTerminal(id)
      expect(await apruebaElCliente(id)).toMatchObject({ approvedNumber: 2 })
    })

    it('por $0.01, o dejando $0.01 por cobrar: no se guarda ni se manda', async () => {
      const id = await abonado(800)
      await sinEscribir(() => guarda(id, 1000.01), importe('El precio no puede cambiar por sólo $0.01. Déjalo en $1,000.00.'))
      await sinEscribir(() => guarda(id, 800.01), importe('Con eso faltaría $0.01. Deja el precio en $800.00.'))
      const nuevo = alta(await cliente(v), { draft: cotizacion(0.01) })
      await sinEscribir(() => crearEncargo(v, nuevo, quien()), importe('Con eso faltaría $0.01. Deja el precio en $0.00.'))
    })

    it('un abono deja $0.01 a la versión ya escrita: no se manda, y al cliente no se le habla de centavos', async () => {
      const id = await abonado(800)
      await guarda(id, 900.01)
      const mandada = await abonado(800)
      await guarda(mandada, 900.01)
      await manda(mandada)
      for (const cual of [id, mandada]) await abono(cual, 100)
      const centavo = importe('Con eso faltaría $0.01. Deja el precio en $900.00.')
      await sinEscribir(() => manda(id), centavo)
      await sinEscribir(() => aprueba(id), centavo)
      await sinEscribir(() => apruebaElCliente(mandada), QUE_LO_REVISE)
    })

    it('con un Adicional abierto: sube y baja ahí, de lo último hacia atrás', async () => {
      const id = await abonado(1000)
      await conPrecioNuevo(id, 1200)
      await conPrecioNuevo(id, 1500)
      const renglon = (monto: number) => ['Adicional de E-0001: ajuste de precio', monto, 'IVA_16']
      const elAdicional = async () => (await cuentas(id))[1]
      expect(await elAdicional()).toMatchObject({ total: 500, falta: 500, renglones: [renglon(200), renglon(300)] })
      await conPrecioNuevo(id, 1400)
      expect(await elAdicional()).toMatchObject({ total: 400, renglones: [renglon(200), renglon(200)] })
      await abono(id, 50)
      await conPrecioNuevo(id, 1150)
      expect(await elAdicional()).toMatchObject({ estado: 'PARTIAL', total: 150, falta: 100, renglones: [renglon(150)] })

      await guarda(id, 1040)
      await sinEscribir(() => manda(id), menosDeLoPagado('Ya recibiste $1,050.00. Devuelve $10.00 antes de bajar el precio.'))
      await guarda(id, 999)
      await sinEscribir(() => manda(id), YA_PAGADO)
      await conPrecioNuevo(id, 1050)
      expect(await elAdicional()).toMatchObject({ estado: 'PAID', total: 50, falta: 0, renglones: [renglon(50)] })
      expect(await cuentas(id)).toHaveLength(2)
      expect((await ficha(id)).money).toMatchObject({ agreed: 1050, received: 1050, remaining: 0 })
    })

    it('el Adicional sin abonos que ya no va queda en $0, no como venta; y si vuelve a subir, sigue la cuenta', async () => {
      const id = await abonado(1000)
      await conPrecioNuevo(id, 1200)
      expect((await conPrecioNuevo(id, 1000)).money).toMatchObject({ agreed: 1000, received: 1000, remaining: 0 })
      const enCero = { folio: 'E-0001-2', estado: 'REFUNDED', total: 0, falta: 0, renglones: [['Ajuste de precio', 0, 'IVA_16']] }
      expect((await cuentas(id))[1]).toEqual(enCero)
      expect((await fila(id)).orders[1]).toMatchObject({ status: 'CONFIRMED', loyaltyEligibleAt: null })
      expect((await resumen(hoyDeNegocio(ZONA))).netSales).toBe(1000)
      expect((await conPrecioNuevo(id, 1300)).money).toMatchObject({ remaining: 300 })
      expect((await cuentas(id)).slice(1)).toMatchObject([enCero, { folio: 'E-0001-3', estado: 'PENDING', total: 300 }])
    })

    it('queda de regalo sin que nadie haya pagado: su cuenta queda en $0 y se entrega', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      expect((await conPrecioNuevo(id, 0)).money).toMatchObject({ agreed: 0, remaining: 0 })
      expect(await cuentas(id)).toMatchObject([
        { folio: 'E-0001', estado: 'REFUNDED', total: 0, renglones: [['Ajuste de precio', 0, 'IVA_16']] },
      ])
      expect(await entrega(id)).toMatchObject({ status: 'DELIVERED' })
    })

    it.each([
      ['sube', 1200, 200],
      ['no cambia', 1000, 0],
    ])('un cambio que %s, aprobado después de perdonar: lo perdonado no vuelve a deberse', async (_caso, total, falta) => {
      const id = await abonado(700)
      await guarda(id, total)
      await manda(id)
      await perdona(id, 300)
      await apruebaElCliente(id)
      expect((await ficha(id)).money).toMatchObject({ agreed: total, received: 700, remaining: falta })
      expect(await cuentas(id)).toHaveLength(falta ? 2 : 1)
    })

    it('lo recibido antes lo cubría todo y sube: no hay Adicional, la cuenta que se abre es la principal', async () => {
      const id = await encargo(1000, { receivedBefore: 1000 })
      expect((await conPrecioNuevo(id, 1200)).money).toMatchObject({ receivedBefore: 1000, remaining: 200 })
      expect(await cuentas(id)).toEqual([])
      await abono(id, 200)
      expect(await cuentas(id)).toMatchObject([
        { folio: 'E-0001', estado: 'PAID', total: 200, renglones: [['Saldo de E-0001 · Pieza', 200, 'IVA_16']] },
      ])
    })

    it('la primera aprobación por menos de lo recibido antes: mandarla y aprobarla, 409', async () => {
      const id = await crear(3000, { receivedBefore: 3000 })
      await guarda(id, 2500)
      await sinEscribir(() => manda(id), CORRIGE_ANTES)
      await sinEscribir(() => aprueba(id), CORRIGE_ANTES)
      await antesDeAvoqado(id, 2500)
      expect((await aprueba(id)).money).toMatchObject({ agreed: 2500, receivedBefore: 2500, remaining: 0 })
    })

    it('el mes anterior contesta lo mismo antes y después de aprobar, suba, baje o se cierre', async () => {
      const dia = diaDeNegocioDe(haceDias(30), ZONA)
      const viejo = async (importe: number) => {
        const id = await encargo()
        const e = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
        await cuentaDeEncargo(e, { total: 1000, abonos: [{ importe, cuando: haceDias(30), metodo: 'BANK_TRANSFER' }] })
        return id
      }
      const [sube, baja, seCierra] = [await viejo(300), await viejo(300), await viejo(600)]
      const foto = async () => ({ resumen: await resumen(dia), resultados: await getIncomeStatement(v, { from: dia, to: dia }) })
      const antes = await foto()
      expect(antes.resumen.workOrderPayments).toBe(1200)
      await conPrecioNuevo(sube, 1500)
      await conPrecioNuevo(baja, 500)
      await conPrecioNuevo(seCierra, 600)
      expect(await foto()).toEqual(antes)
      expect((await resumen(hoyDeNegocio(ZONA))).netSales).toBe(600)
    })
  })

  describe('a la vez que un abono', () => {
    const pedir = (importe: number, falta: number) => ({
      ...{ moneyKey: randomUUID(), method: 'BANK_TRANSFER' as const },
      ...{ amount: D(importe), expectedRemaining: D(falta) },
    })
    const porAprobar = async (total: number) => {
      const id = await abonado(300)
      await guarda(id, total)
      await manda(id)
      return id
    }

    it('se aprueba primero: el abono espera, ve otra cifra y no entra', async () => {
      const id = await porAprobar(800)
      const quedan = await cruzar(
        prisma,
        () => falla(apruebaElCliente(id)),
        () => falla(abonar(v, id, pedir(700, 700), quien())),
        /WITH RECURSIVE/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_CHANGED'])
      expect((await ficha(id)).money).toMatchObject({ agreed: 800, received: 300, remaining: 500 })
    })

    it('el abono entra primero: aprobar espera y ya cuenta con él', async () => {
      const id = await porAprobar(800)
      const [{ id: orderId }] = (await fila(id)).orders
      const pesos = { orderId, amount: '600', tipAmount: '0', taxAmount: '0', discountAmount: '0' }
      const quedan = await cruzar(
        prisma,
        () => falla(createManualPayment(v, staffId, { ...pesos, method: 'BANK_TRANSFER', source: 'OTHER' })),
        () => falla(apruebaElCliente(id)),
        /WITH RECURSIVE/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_PRICE_BELOW_PAID'])
      expect((await ficha(id)).money).toMatchObject({ agreed: 1000, received: 900, remaining: 100 })
    })

    it('se aprueba otra versión entre abrir la cuenta y cobrar: el abono no entra, y la cuenta ya dice lo nuevo', async () => {
      const id = await encargo()
      await guarda(id, 1200)
      await manda(id)
      const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const abrir = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
        const abierta = await original(...a)
        await apruebaElCliente(id)
        return abierta
      }) as never)
      expect(await falla(abonar(v, id, pedir(1000, 1000), quien()))).toBe('WORK_ORDER_CHANGED')
      abrir.mockRestore()
      expect(await cuentas(id)).toMatchObject([{ folio: 'E-0001', estado: 'PENDING', total: 1200, falta: 1200 }])
    })
  })

  describe('la tasa', () => {
    const IVA = { statusCode: 400, code: 'WORK_ORDER_HAS_PAYMENTS', message: 'Ya hay un abono: el IVA no se cambia.' }
    const OTRA = { ivaTratamiento: 'IVA_8' } as const

    it('con un abono, aunque ya se haya regresado: no se guarda', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300)
      await sinEscribir(() => guarda(id, 1000, OTRA), IVA)
      await regresa(id, cobro, 300, 300)
      expect((await ficha(id)).money).toMatchObject({ received: 0, remaining: 1000 })
      await sinEscribir(() => guarda(id, 1000, OTRA), IVA)
    })

    it('el abono llegó después de escribirla: no se manda ni se aprueba', async () => {
      const [id, mandada] = [await encargo(), await encargo()]
      for (const cual of [id, mandada]) await guarda(cual, 1000, OTRA)
      await manda(mandada)
      for (const cual of [id, mandada]) await abono(cual, 300)
      await sinEscribir(() => manda(id), IVA)
      await sinEscribir(() => aprueba(id), IVA)
      await sinEscribir(() => apruebaElCliente(mandada), QUE_LO_REVISE)
    })

    it('con una cuenta sin un solo cobro, se deja y la cuenta queda con la nueva', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      expect(await conPrecioNuevo(id, 1000, OTRA)).toMatchObject({ ivaTratamiento: 'IVA_8' })
      expect(await cuentas(id)).toMatchObject([{ total: 1000, renglones: [['Pieza · Trabajo', 1000, 'IVA_8']] }])
    })

    it('y sin cuenta, como siempre', async () => {
      const id = await encargo()
      expect(await conPrecioNuevo(id, 1000, OTRA)).toMatchObject({ ivaTratamiento: 'IVA_8' })
      expect(await cuentas(id)).toEqual([])
    })

    it('en un Adicional sin un solo cobro, todos sus renglones quedan con la nueva', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      await antesDeAvoqado(id, 1000)
      await antesDeAvoqado(id, 600)
      await conPrecioNuevo(id, 1100, OTRA)
      expect((await cuentas(id))[1]).toMatchObject({
        total: 500,
        renglones: [
          ['Adicional de E-0001: ajuste de lo recibido antes', 400, 'IVA_8'],
          ['Adicional de E-0001: ajuste de precio', 100, 'IVA_8'],
        ],
      })
      await conPrecioNuevo(id, 950)
      expect((await cuentas(id))[1]).toMatchObject({
        total: 350,
        renglones: [['Adicional de E-0001: ajuste de lo recibido antes', 350, 'IVA_16']],
      })
    })
  })

  describe('lo recibido antes de usar Avoqado', () => {
    const ACCION = 'WORK_ORDER_RECEIVED_BEFORE_SET'

    it('en el alta: pide el permiso de devolver, y repetirla no lo anota otra vez', async () => {
      const pedido = alta(await cliente(v), { draft: cotizacion(1000), receivedBefore: 300 })
      await sinEscribir(() => crearEncargo(v, pedido, quien({ devolver: false })), {
        statusCode: 403,
        message: 'Para anotar lo recibido antes necesitas el permiso de devolver.',
      })
      const { id } = await crearEncargo(v, pedido, quien())
      expect((await crearEncargo(v, pedido, quien())).id).toBe(id)
      expect(await fila(id)).toMatchObject({ receivedBefore: D(300), version: 1 })
      expect((await delHistorial(id, ACCION)).map(e => e.data)).toEqual([{ folio: 'E-0001', quoteNumber: 1, before: 0, after: 300 }])
      // Sin nada que anotar no se pide, ni deja renglón.
      const otro = await crear(1000, { receivedBefore: 0 }, quien({ devolver: false }))
      expect(await fila(otro)).toMatchObject({ receivedBefore: null })
      expect(await delHistorial(otro, ACCION)).toEqual([])
    })

    it('en el alta: más que el total, o dejando $0.01, 400 con lo que sí cabe', async () => {
      const nuevo = alta(await cliente(v), { draft: cotizacion(1000) })
      const con = (receivedBefore: number) => () => crearEncargo(v, { ...nuevo, receivedBefore }, quien())
      await sinEscribir(con(1000.01), importe('Es más que el total del encargo. Anota $1,000.00 o menos.', 1000))
      await sinEscribir(con(999.99), importe('Con eso faltaría $0.01. Anota $1,000.00.', 1000))
    })

    it('antes de aprobar: cabe en el borrador y, si ya se mandó, en lo mandado', async () => {
      const id = await crear(1000)
      await sinEscribir(() => antesDeAvoqado(id, 1200), importe('Es más que el total del encargo. Anota $1,000.00 o menos.', 1000))
      const antes = await version(id)
      await antesDeAvoqado(id, 300)
      expect(await fila(id)).toMatchObject({ receivedBefore: D(300), version: antes + 1, orders: [] })
      await manda(id)
      await sinEscribir(() => antesDeAvoqado(id, 999.99), importe('Con eso faltaría $0.01. Anota $1,000.00.', 1000))
      await antesDeAvoqado(id, 500)
      expect((await delHistorial(id, ACCION)).map(e => e.data)).toEqual([
        { folio: 'E-0001', quoteNumber: 1, before: 300, after: 500 },
        { folio: 'E-0001', quoteNumber: 1, before: 0, after: 300 },
      ])
      // Escribió otra: cabe en ésa, que es la que se va a aprobar.
      await guarda(id, 1500)
      await antesDeAvoqado(id, 1500)
      await antesDeAvoqado(id, 0)
      expect(await fila(id)).toMatchObject({ receivedBefore: null })
    })

    it('aprobado: cabe en lo aprobado, aunque haya un cambio por más', async () => {
      const id = await encargo()
      await guarda(id, 1500)
      await sinEscribir(() => antesDeAvoqado(id, 1200), importe('Es más que el total del encargo. Anota $1,000.00 o menos.', 1000))
      expect((await antesDeAvoqado(id, 400)).money).toMatchObject({ receivedBefore: 400, remaining: 600, accounts: [] })
    })

    it('con una cuenta sin cobros, la reescribe; y después de cambiar el precio sigue siendo un solo renglón', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      const conSaldo = (monto: number) => [
        { folio: 'E-0001', estado: 'PENDING', total: monto, falta: monto, renglones: [['Saldo de E-0001 · Pieza', monto, 'IVA_16']] },
      ]
      await antesDeAvoqado(id, 300)
      expect(await cuentas(id)).toEqual(conSaldo(700))
      await guarda(id, 1200, {}, [
        { concept: 'Hechura', quantity: 1, unitPrice: 1000 },
        { concept: 'Piedra', quantity: 1, unitPrice: 200 },
      ])
      await aprueba(id)
      expect(await cuentas(id)).toEqual(conSaldo(900))
      await antesDeAvoqado(id, 0)
      expect(await cuentas(id)).toMatchObject([
        {
          total: 1200,
          renglones: [
            ['Pieza · Hechura', 1000, 'IVA_16'],
            ['Pieza · Piedra', 200, 'IVA_16'],
          ],
        },
      ])
    })

    it('igual a lo acordado: ya no falta nada y se entrega sin cuenta', async () => {
      const id = await encargo()
      expect((await antesDeAvoqado(id, 1000)).money).toMatchObject({ receivedBefore: 1000, remaining: 0, accounts: [] })
      expect(await entrega(id)).toMatchObject({ status: 'DELIVERED' })
      expect(await cuentas(id)).toEqual([])
    })

    it('igual a lo acordado con la cuenta ya abierta: queda en $0; y si era un error, lo que falta va en otra', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      expect((await antesDeAvoqado(id, 1000)).money).toMatchObject({ remaining: 0 })
      expect(await cuentas(id)).toMatchObject([{ estado: 'REFUNDED', total: 0, renglones: [['Ajuste de lo recibido antes', 0, 'IVA_16']] }])
      expect((await antesDeAvoqado(id, 300)).money).toMatchObject({ receivedBefore: 300, remaining: 700 })
      expect((await cuentas(id))[1]).toMatchObject({
        ...{ folio: 'E-0001-2', total: 700 },
        renglones: [['Adicional de E-0001: ajuste de lo recibido antes', 700, 'IVA_16']],
      })
      expect((await antesDeAvoqado(id, 500)).money).toMatchObject({ remaining: 500 })
      expect(await cuentas(id)).toHaveLength(2)
    })

    it('ya hay un abono, aunque se haya regresado: 409', async () => {
      const YA_HAY = {
        ...{ statusCode: 409, code: 'WORK_ORDER_HAS_PAYMENTS' },
        message: 'Ya hay un abono: lo recibido antes ya no se cambia.',
      }
      const id = await encargo()
      const cobro = await abono(id, 300)
      await sinEscribir(() => antesDeAvoqado(id, 100), YA_HAY)
      await regresa(id, cobro, 300, 300)
      await sinEscribir(() => antesDeAvoqado(id, 100), YA_HAY)
    })

    it('ya se le perdonó todo: no se le puede quitar más', async () => {
      const id = await encargo()
      await perdona(id, 1000)
      await sinEscribir(() => antesDeAvoqado(id, 300), {
        ...{ statusCode: 409, code: 'WORK_ORDER_HAS_PAYMENTS' },
        message: 'Este encargo ya no debe nada: lo recibido antes ya no se cambia.',
      })
    })

    it('esperando en la terminal, cambiado por alguien más o ya entregado: 409', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      await esperandoEnLaTerminal(id)
      await sinEscribir(() => antesDeAvoqado(id, 300), {
        ...{ statusCode: 409, code: 'WORK_ORDER_AT_TERMINAL' },
        message: 'Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para cambiar lo recibido antes.',
      })
      const vieja = { expectedVersion: (await version(id)) - 1, amount: D(300) }
      await sinEscribir(() => cambiarLoRecibidoAntes(v, id, vieja, quien()), CAMBIO)
      const entregado = await encargo(0)
      await entrega(entregado)
      await sinEscribir(() => antesDeAvoqado(entregado, 0), { statusCode: 409, code: 'WORK_ORDER_CLOSED' })
    })

    it('a la vez que el primer abono: el que llega después ve lo que dejó el primero', async () => {
      const id = await encargo()
      await abrirSinCobrar(id)
      const pedido = { expectedVersion: await version(id), amount: D(300) }
      const pesos = { amount: D(1000), expectedRemaining: D(1000) }
      const quedan = await cruzar(
        prisma,
        () => falla(cambiarLoRecibidoAntes(v, id, pedido, quien())),
        () => falla(abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())),
        /WITH RECURSIVE/,
      )
      expect(quedan).toEqual(['hecho', 'WORK_ORDER_CHANGED'])
      expect((await ficha(id)).money).toMatchObject({ receivedBefore: 300, received: 0, remaining: 700 })
    })
  })
})
