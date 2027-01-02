import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { CashDrawerReconcilerJob } from '@/jobs/cash-drawer-reconciler.job'
import { logAction } from '@/services/dashboard/activity-log.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getRefundsReport } from '@/services/dashboard/refunds.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { getShiftById, getShifts } from '@/services/dashboard/shift.dashboard.service'
import { calculateExpectedAmount, closeSession, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import { getCategoriasDelCorte } from '@/services/mobile/categoriasDelCorte.service'
import * as cajon from '@/services/shared/cashDrawerPosting'
import { quitarPuntosPorReembolso } from '@/services/shared/puntosAlReembolsar'
import { closeShiftForVenue } from '@/services/tpv/shift.tpv.service'
import { grantStamp, reverseStampForOrder } from '@/services/wallet/stampLedger.service'
import { abonar, type AbonoInput } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo, type Actor } from '@/services/workOrders/candado'
import { abrirAdicionalEnTx } from '@/services/workOrders/cuenta'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { cuantoEntro } from '@/services/workOrders/dinero'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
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
const HORA = 60 * 60_000
const D = (n: number) => new Prisma.Decimal(n)
type Caja = 'abierta' | 'firmada' | 'ninguna'
type Turno = 'abierto' | 'firmado' | 'ninguno'

/** Encargos, bloque 1a-3a, tarea 5: «Lo anoté mal», el Adicional y «Todavía lo debe». */
describe('Encargos: corregir un abono', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  beforeEach(async () => {
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(async () => {
    jest.restoreAllMocks()
    await limpiarNegocioDePrueba(v)
    await prisma.cashDrawerSession.deleteMany({ where: { venueId: v } })
    await prisma.shift.deleteMany({ where: { venueId: v } })
    await prisma.cashRegister.deleteMany({ where: { venueId: v } })
  })
  afterAll(limpiar)

  const quien = (): Actor => ({ staffId, verCostos: false, verLiga: false, devolver: true, sacarEfectivo: true })
  const encargo = async (total = 1000, deQuien?: string) => {
    const draft = borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
    const { id } = await crearEncargo(v, alta(deQuien ?? (await cliente(v)), { draft }), quien())
    await aprobar(id)
    return id
  }
  /** Anota un abono y contesta su id. */
  const abono = async (id: string, importe: number, falta: number, method: AbonoInput['method'] = 'BANK_TRANSFER', mas = {}) => {
    const pesos = { amount: D(importe), expectedRemaining: D(falta) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method, ...pesos, ...mas }, quien())).money!.movements[0].id
  }
  const cifras = (dice: number, fue: number, mas: { dueOn?: string; moneyKey?: string } = {}) => ({
    moneyKey: randomUUID(),
    seenAmount: D(dice),
    actualAmount: D(fue),
    ...mas,
  })
  const corregir = (id: string, paymentId: string, dice: number, fue: number, mas: Parameters<typeof cifras>[2] = {}) =>
    corregirAbono(v, id, paymentId, cifras(dice, fue, mas), quien())
  const regresar = (id: string, paymentId: string, seen: number, amount: number, mas: { dueOn?: string } = {}) => {
    const p = { moneyKey: randomUUID(), seenRefundable: D(seen), amount: D(amount), how: 'SAME' as const, ...mas }
    return regresarDinero(v, id, paymentId, p, quien())
  }
  const ficha = (id: string) => fichaDe(v, id, quien())
  const debe = async (id: string, refundId: string, mas: { dueOn?: string } = {}) =>
    todaviaLoDebe(v, id, refundId, { expectedVersion: (await ficha(id)).version, ...mas }, quien())
  const adicional = (id: string, monto: number) =>
    conEncargo(v, id, { conCuenta: true }, (tx, e, cuenta) =>
      abrirAdicionalEnTx(tx, e, cuenta, { monto: D(monto), motivo: 'Grabado', creadaPor: null }),
    )
  const entregar = (id: string) => prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED', deliveredAt: new Date() } })
  const cancelar = (id: string) => prisma.workOrder.update({ where: { id }, data: { status: 'CANCELLED' } })
  const pagos = (workOrderId: string, type: 'REFUND' | 'REGULAR') =>
    prisma.payment.findMany({ where: { order: { workOrderId }, type }, orderBy: { createdAt: 'asc' } })
  const delHistorial = async (id: string, accion: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action === accion).map(e => e.data)
  const corregidos = (id: string) => delHistorial(id, 'WORK_ORDER_PAYMENT_CORRECTED')
  const entro = async (paymentId: string) => {
    const r = await cuantoEntro(prisma, paymentId)
    return [r.entro, r.regresado].map(Number)
  }
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }
  const CERRADO = { statusCode: 409, code: 'WORK_ORDER_CLOSED' }
  const IMPORTE = { statusCode: 400, code: 'WORK_ORDER_AMOUNT' }
  const SIN_DIA = { statusCode: 400, code: 'WORK_ORDER_DUE_ON', message: 'Escoge qué día te lo paga.' }
  const resumen = async (dia: 'ayer' | 'hoy') => {
    const fecha = hoyDeNegocio(ZONA, new Date(Date.now() - (dia === 'ayer' ? 24 * HORA : 0)))
    const { summary: s } = await getSalesSummary(v, {
      startDate: inicioDelDiaDeNegocio(fecha, ZONA).toISOString(),
      endDate: finDelDiaDeNegocio(fecha, ZONA).toISOString(),
      timezone: ZONA,
      diaDeNegocio: true,
      includePrepaid: true,
    })
    return { abonos: s.workOrderPayments, neto: s.totalCollected, ventas: s.netSales, reembolsos: s.refunds }
  }

  describe('de más', () => {
    it('$1,000 que eran $100, sin cerrar: se devuelven $900 y vuelven a deberse; para el Resumen, hoy', async () => {
      const id = await encargo(2000)
      const cobro = await abono(id, 1000, 2000)
      const { money, version } = await corregir(id, cobro, 1000, 100)
      expect(money).toMatchObject({ received: 100, remaining: 1900, accounts: [{ state: 'OPEN', remaining: 1900 }] })
      expect(money!.movements).toMatchObject([{ kind: 'REFUND', amount: 900, tip: 0, method: 'BANK_TRANSFER' }, { id: cobro }])
      expect(version).toBe(2) // no lo cambió nadie: quien tenía la ficha abierta puede seguir
      expect(await corregidos(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, before: 1000, after: 100 }])
      expect(await resumen('hoy')).toEqual({ abonos: 100, neto: 0, ventas: 0, reembolsos: 0 })
      const [devolucion] = await pagos(id, 'REFUND')
      expect(devolucion.processorData).toMatchObject({ correccion: true, originalPaymentId: cobro })
      expect(devolucion.processorData).not.toHaveProperty('debidaEn') // se debe en su misma cuenta
    })

    it('ya pagada: en la misma transacción nace E-0001-2 por $900', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      const { money } = await corregir(id, cobro, 1000, 100)
      expect(money).toMatchObject({ received: 100, remaining: 900 })
      expect(money!.accounts).toMatchObject([
        { folio: 'E-0001', state: 'PAID', total: 1000, remaining: 0 },
        { folio: 'E-0001-2', state: 'OPEN', additional: true, total: 900, remaining: 900 },
      ])
      const [{ processorData }] = await pagos(id, 'REFUND')
      expect(processorData).toMatchObject({ correccion: true, debidaEn: money!.accounts[1].orderId })
      // Y se cobra como cualquier otra.
      await abono(id, 900, 900)
      expect((await ficha(id)).money).toMatchObject({ received: 1000, remaining: 0 })
    })

    it('ya pagada y con un adicional abierto: se le suma', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      const { id: abierta } = await adicional(id, 400)
      const { money } = await corregir(id, cobro, 1000, 100)
      expect(money!.accounts).toMatchObject([{ state: 'PAID' }, { orderId: abierta, state: 'OPEN', total: 1300, remaining: 1300 }])
      expect(await prisma.order.count({ where: { workOrderId: id } })).toBe(2)
    })

    it('en «Reembolsos» la nota dice que es una corrección', async () => {
      const id = await encargo()
      await corregir(id, await abono(id, 500, 1000), 500, 100)
      const [desde, hasta] = [-HORA, HORA].map(ms => new Date(Date.now() + ms).toISOString())
      const { refunds } = await getRefundsReport(v, { startDate: desde, endDate: hasta })
      expect(refunds).toMatchObject([{ orderNumber: 'E-0001', totalAmount: 400, note: 'Corrección de un abono' }])
    })

    it('ya pagada, por $0.01: dice que esa diferencia no se corrige', async () => {
      const id = await encargo(100)
      const cobro = await abono(id, 100, 100)
      await sinEscribir(() => corregir(id, cobro, 100, 99.99), {
        ...IMPORTE,
        message: 'Una diferencia de $0.01 no se puede corregir en una cuenta ya pagada.',
      })
      const sinCerrar = await encargo()
      expect((await corregir(sinCerrar, await abono(sinCerrar, 100, 1000), 100, 99.99)).money).toMatchObject({ remaining: 900.01 })
    })

    it('si algo falla a la mitad, no queda ni la devolución ni el adicional', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      await entregar(id)
      await sinEscribir(() => corregir(id, cobro, 1000, 100), SIN_DIA) // lo último que se revisa, con las dos ya escritas
      expect((await corregir(id, cobro, 1000, 100, { dueOn: '2099-03-01' })).money).toMatchObject({ received: 100, remaining: 900 })
    })

    it('a $0: se devuelve entero', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000, 'CREDIT_CARD')
      expect((await corregir(id, cobro, 300, 0)).money).toMatchObject({ received: 0, remaining: 1000 })
      expect(await entro(cobro)).toEqual([0, 0])
    })
  })

  describe('de menos', () => {
    it('$300 que eran $500: otro abono de $200, con la misma forma de pago', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000, 'CREDIT_CARD')
      const { money, version } = await corregir(id, cobro, 300, 500)
      expect(money).toMatchObject({ received: 500, remaining: 500 })
      expect(money!.movements).toMatchObject([{ kind: 'PAYMENT', amount: 200, tip: 0, method: 'CREDIT_CARD', manual: true }, { id: cobro }])
      expect(version).toBe(2)
      expect((await pagos(id, 'REGULAR'))[1].processorData).toMatchObject({ corrige: cobro })
      expect(await corregidos(id)).toEqual([{ folio: 'E-0001', quoteNumber: 1, before: 300, after: 500 }])
      expect(await delHistorial(id, 'WORK_ORDER_PAYMENT_ADDED')).toHaveLength(1) // una corrección no es otro abono
      expect(await resumen('hoy')).toMatchObject({ abonos: 500 })
    })

    it('más de lo que falta, o que deje $0.01: 400 con lo que sí cabe', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      await abono(id, 600, 700)
      const message = 'Es más de lo que falta. Anota $400.00 o menos.'
      await sinEscribir(() => corregir(id, cobro, 300, 500), { ...IMPORTE, message, details: { suggested: 400 } })
      await sinEscribir(() => corregir(id, cobro, 300, 399.99), {
        ...IMPORTE,
        message: 'Con eso faltaría $0.01. Anota $400.00.',
        details: { suggested: 400 },
      })
      expect((await corregir(id, cobro, 300, 400)).money).toMatchObject({ received: 1000, remaining: 0, accounts: [{ state: 'PAID' }] })
      // Ya no falta nada: no pudo haber entrado más.
      await sinEscribir(() => corregir(id, cobro, 400, 500), { ...IMPORTE, details: { suggested: 400 } })
    })
  })

  /**
   * El abono entró ayer y se corrige hoy. De su caja y su turno, los de ayer siguen abiertos, ya se firmaron o no hubo; hoy hay otra caja con su
   * turno y, donde los de ayer ya no están, también los nuevos de esa misma caja.
   */
  describe('la caja y el turno son los de donde entró, nunca los de hoy', () => {
    const crearTurno = async (cashRegisterId: string | null) =>
      (await prisma.shift.create({ data: { venueId: v, staffId, startTime: new Date(Date.now() - 60_000), cashRegisterId } })).id
    const crearCaja = async (cashRegisterId: string | null, shiftId: string | null) => {
      const apertura = { openedByStaffId: staffId, openedByName: 'Lupita', openedAt: new Date(Date.now() - 60_000), startingAmount: D(500) }
      return (await prisma.cashDrawerSession.create({ data: { venueId: v, cashRegisterId, shiftId, ...apertura } })).id
    }

    const sembrar = async (caja: Caja, turno: Turno, importe: number, method: 'CASH' | 'BANK_TRANSFER' = 'CASH') => {
      const barra = (await prisma.cashRegister.create({ data: { venueId: v, name: 'Barra' } })).id
      // Sin ninguna abierta, el efectivo es de la principal.
      const [suya, otra] = caja === 'ninguna' ? [null, barra] : [barra, null]
      const turnoId = turno === 'ninguno' ? null : await crearTurno(suya)
      const juntos = (caja === 'abierta') === (turno === 'abierto')
      const cajaId = caja === 'ninguna' ? null : await crearCaja(suya, juntos ? turnoId : null)
      const id = await encargo()
      const cobro = await abono(id, importe, 1000, method, suya && method === 'CASH' ? { cashRegister: suya } : {})

      if (caja === 'firmada' && turno === 'firmado') {
        await closeSession({ venueId: v, staffId, staffName: 'Lupita', actualAmount: 500 + importe, sessionId: cajaId! })
      } else if (caja === 'firmada') {
        const corte = { actualAmount: D(500 + importe), overShort: D(0), closedByStaffId: staffId }
        await prisma.cashDrawerSession.update({ where: { id: cajaId! }, data: { status: 'CLOSED', closedAt: new Date(), ...corte } })
      }
      if (turno === 'firmado') {
        await prisma.shift.updateMany({ where: { id: turnoId!, status: 'OPEN' }, data: { status: 'CLOSED', endTime: new Date() } })
      }

      // Todo eso fue ayer.
      const ayer = new Date(Date.now() - 24 * HORA)
      const [inicio, fin] = [new Date(+ayer - HORA), new Date(+ayer + HORA)]
      await prisma.payment.updateMany({ where: { venueId: v }, data: { createdAt: ayer } })
      await prisma.cashDrawerEvent.updateMany({ where: { venueId: v }, data: { createdAt: ayer } })
      await prisma.cashDrawerSession.updateMany({ where: { venueId: v }, data: { openedAt: inicio } })
      await prisma.cashDrawerSession.updateMany({ where: { venueId: v, status: 'CLOSED' }, data: { closedAt: fin } })
      await prisma.shift.updateMany({ where: { venueId: v }, data: { startTime: inicio } })
      await prisma.shift.updateMany({ where: { venueId: v, status: 'CLOSED' }, data: { endTime: fin } })

      const deOtra = { registro: otra, turno: await crearTurno(otra), caja: '' }
      deOtra.caja = await crearCaja(otra, deOtra.turno)
      const turnoDeSuya = turno === 'abierto' ? null : await crearTurno(suya)
      const cajaDeSuya = caja === 'abierta' ? null : await crearCaja(suya, turnoDeSuya)
      return {
        id,
        cobro,
        origen: { caja: cajaId, turno: turnoId },
        hoy: {
          cajas: [deOtra.caja, ...(cajaDeSuya ? [cajaDeSuya] : [])],
          turnos: [deOtra.turno, ...(turnoDeSuya ? [turnoDeSuya] : [])],
          // Lo que falta se liquida en su misma caja si hoy es otra apertura y otro turno: ahí es donde se mezclarían.
          liquida: cajaDeSuya && turnoDeSuya ? { registro: suya, turno: turnoDeSuya, caja: cajaDeSuya } : deOtra,
        },
      }
    }

    const laCaja = async (id: string) => {
      const sesion = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id }, include: { events: true } })
      const { tenderBreakdown } = await getTenderBreakdown(v, new Date(0), new Date(), id)
      const categorias = (await getCategoriasDelCorte(v, id, true)) as { total: number }
      const suma = (tarde: boolean) => ({ ...sesion, events: sesion.events.filter(e => e.posteriorAlCierre === tarde) })
      return {
        esperado: calculateExpectedAmount(suma(false)),
        despues: calculateExpectedAmount({ ...suma(true), startingAmount: 0 }),
        formas: tenderBreakdown.map(t => [t.method, t.total]),
        categorias: categorias.total,
      }
    }
    const elTurno = async (id: string) => {
      const { totalSales, totalOrders, stats } = await getShiftById(v, id)
      const enLaLista = (await getShifts(v, 1, 50)).data.find((t: any) => t.id === id)
      const guardado = await prisma.shift.findUniqueOrThrow({ where: { id } })
      return {
        detalle: Number(totalSales),
        lista: Number(enLaLista.totalSales),
        guardado: Number(guardado.totalSales),
        ventas: totalOrders,
        cobros: stats.totalPayments,
      }
    }
    const losDeHoy = async ({ cajas, turnos }: { cajas: string[]; turnos: string[] }) => ({
      cajas: await Promise.all(cajas.map(laCaja)),
      turnos: await Promise.all(turnos.map(elTurno)),
    })
    const turnoDe = (pesos: number, cobros: number, ventas = 0) => ({ detalle: pesos, lista: pesos, guardado: pesos, ventas, cobros })

    const CASOS = (['abierta', 'firmada', 'ninguna'] as Caja[]).flatMap(caja =>
      (['abierto', 'firmado', 'ninguno'] as Turno[]).flatMap(turno =>
        (
          [
            ['de más', 500, 100],
            ['de menos', 300, 500],
          ] as const
        ).map(([lado, dice, fue]) => ({ caja, turno, lado, dice, fue })),
      ),
    )
    it.each(CASOS)('caja $caja, turno $turno, $lado', async ({ caja, turno, dice, fue }) => {
      const { id, cobro, origen, hoy } = await sembrar(caja, turno, dice)
      const cajaDeAyer = origen.caja && (await laCaja(origen.caja))
      const turnoDeAyer = origen.turno && (await elTurno(origen.turno))
      const antes = await losDeHoy(hoy)
      const [ayer, deHoy] = [await resumen('ayer'), await resumen('hoy')]

      await corregir(id, cobro, dice, fue)
      const diferencia = fue - dice
      const [fila] = await prisma.payment.findMany({ where: { venueId: v }, orderBy: { createdAt: 'desc' }, take: 1 })
      expect(Number(fila.amount)).toBe(diferencia)
      expect(await losDeHoy(hoy)).toEqual(antes)
      expect(await resumen('ayer')).toEqual(ayer)
      expect(await resumen('hoy')).toEqual({ ...deHoy, abonos: diferencia })

      // Donde entró.
      const delCajon = await prisma.cashDrawerEvent.findMany({ where: { venueId: v, localId: { endsWith: fila.id } } })
      const avisos = jest
        .mocked(logAction)
        .mock.calls.filter(([a]) => a.venueId === v && a.action === 'CASH_DRAWER_EVENT_AFTER_CLOSE').length
      expect(delCajon.map(e => e.sessionId)).toEqual(origen.caja ? [origen.caja] : [])
      expect(avisos).toBe(caja === 'firmada' ? 1 : 0)
      if (caja === 'abierta') {
        expect(await laCaja(origen.caja!)).toEqual({ esperado: 500 + fue, despues: 0, formas: [['CASH', fue]], categorias: fue })
      }
      if (caja === 'firmada') {
        const { esperado } = cajaDeAyer as { esperado: number }
        expect(await laCaja(origen.caja!)).toMatchObject({ esperado, despues: diferencia })
      }
      expect(fila.shiftId).toBe(turno === 'abierto' ? origen.turno : null)
      if (turno === 'abierto') expect(await elTurno(origen.turno!)).toEqual(turnoDe(fue, 2))
      if (turno === 'firmado') expect(await elTurno(origen.turno!)).toEqual(turnoDeAyer)
      // Nadie lo tiene que conciliar: se sabe de quién es.
      expect(await prisma.activityLog.count({ where: { venueId: v, action: 'PAYMENT_WITHOUT_SHIFT', entityId: fila.id } })).toBe(0)

      // Y hoy se liquida: su corte y su turno sólo traen eso.
      const falta = 1000 - fue
      const { registro, turno: deHoyTurno, caja: deHoyCaja } = hoy.liquida
      await abono(id, falta, falta, 'CASH', { cashRegister: registro ?? 'PRINCIPAL' })
      const corte = { esperado: 500 + falta, despues: 0, formas: [['CASH', falta]], categorias: falta }
      expect(await laCaja(deHoyCaja)).toEqual(corte)
      const cierre = await closeShiftForVenue(v, deHoyTurno)
      expect([Number(cierre.totalSales), (cierre.reportData as any).sales.total]).toEqual([falta, falta])
      expect(await elTurno(deHoyTurno)).toEqual(turnoDe(falta, 1, 1))
      // La que cierra el sistema, sin conteo, no guarda foto: se vuelve a leer de los cobros.
      await prisma.cashDrawerSession.update({ where: { id: deHoyCaja }, data: { status: 'CLOSED', closedAt: new Date() } })
      expect(await laCaja(deHoyCaja)).toEqual(corte)
    })

    it.each([
      ['de más', 500, 100],
      ['de menos', 300, 500],
    ] as const)(
      'una transferencia %s: el turno es el suyo; en el corte de hoy sale, como todo lo que no es efectivo',
      async (_, dice, fue) => {
        const { id, cobro, origen, hoy } = await sembrar('firmada', 'ninguno', dice, 'BANK_TRANSFER')
        const antes = await losDeHoy(hoy)
        await corregir(id, cobro, dice, fue)
        const ahora = await losDeHoy(hoy)
        expect(ahora.turnos).toEqual(antes.turnos)
        expect(ahora.cajas.map(c => c.esperado)).toEqual(antes.cajas.map(c => c.esperado))
        expect(ahora.cajas.flatMap(c => c.formas)).toEqual([['BANK_TRANSFER', fue - dice]])
        expect(await prisma.cashDrawerEvent.count({ where: { sessionId: origen.caja! } })).toBe(0)
      },
    )

    it.each([
      ['de más', 'abierta', 500, 100],
      ['de más', 'firmada', 500, 100],
      ['de más', 'ninguna', 500, 100],
      ['de menos', 'abierta', 300, 500],
      ['de menos', 'firmada', 300, 500],
      ['de menos', 'ninguna', 300, 500],
    ] as const)(
      'si el proceso muere antes de anotarlo en la caja, %s: el barrido lo pone en la suya, %s, no en la de hoy',
      async (...caso) => {
        const [, caja, dice, fue] = caso
        const { id, cobro, origen, hoy } = await sembrar(caja, 'ninguno', dice)
        const antes = await losDeHoy(hoy)
        const muere = (['postCashSaleToDrawer', 'postCashRefundToDrawer'] as const).map(f =>
          jest.spyOn(cajon, f).mockResolvedValueOnce('ERROR' as never),
        )
        await corregir(id, cobro, dice, fue)
        muere.forEach(espia => espia.mockRestore())
        const enLaSuya = () => prisma.cashDrawerEvent.findMany({ where: { venueId: v, createdAt: { gte: new Date(Date.now() - HORA) } } })
        // Ni el corte de hoy lo adopta si se firma antes de que pase el barrido.
        for (const sesion of hoy.cajas) expect(await prisma.$transaction(tx => cajon.adoptarAntesDeFirmar(tx, v, sesion))).toBe(0)
        expect(await enLaSuya()).toEqual([])

        const cron = { start: () => undefined, stop: () => undefined }
        const en10 = () => new Date(Date.now() + 10 * 60_000)
        await new CashDrawerReconcilerJob({ cron, now: en10, avisar: async () => undefined } as never).runNow()
        const importe = D(Math.abs(fue - dice))
        const suyo = { sessionId: origen.caja, amount: importe, posteriorAlCierre: caja === 'firmada' }
        expect(await enLaSuya()).toMatchObject(origen.caja ? [suyo] : [])
        expect(await losDeHoy(hoy)).toEqual(antes)
      },
    )
  })

  describe('nunca dos veces ni contra otra cifra', () => {
    it('de menos dos veces con la misma cifra a la vista: la segunda recibe 409', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      await corregir(id, cobro, 300, 500)
      await sinEscribir(() => corregir(id, cobro, 300, 500), CAMBIO)
      expect(await entro(cobro)).toEqual([500, 0])
    })

    it('$300 → $500 → $400: quedan $400', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      await corregir(id, cobro, 300, 500)
      const { money } = await corregir(id, cobro, 500, 400)
      expect(money).toMatchObject({ received: 400, remaining: 600 })
      expect(await entro(cobro)).toEqual([400, 0])
      // Sale de la corrección, que es donde cabe, y todas son del mismo abono.
      const [, otro] = await pagos(id, 'REGULAR')
      expect((await pagos(id, 'REFUND'))[0].processorData).toMatchObject({ originalPaymentId: otro.id })
      expect(await entro(otro.id)).toEqual([400, 0])
      expect((await corregidos(id)).map(({ before, after }) => [before, after])).toEqual([
        [500, 400],
        [300, 500],
      ])
    })

    it.each([
      ['de más', 1000, 600, 400],
      ['de menos', 300, 500, 200],
    ] as const)('dos a la vez, %s: entra una y la otra recibe 409', async (_, dice, fue, diferencia) => {
      const id = await encargo(2000)
      const cobro = await abono(id, dice, 2000)
      const igual = () => corregir(id, cobro, dice, fue).then(f => f.money!.received)
      const [una, otra] = await cruzar(prisma, igual, () => igual().catch(e => e.code), /WITH RECURSIVE/)
      expect([una, otra]).toEqual([fue, 'WORK_ORDER_CHANGED'])
      const movidos = [...(await pagos(id, 'REFUND')), ...(await pagos(id, 'REGULAR')).slice(1)]
      expect(movidos.map(p => Math.abs(Number(p.amount)))).toEqual([diferencia])
    })

    it.each([
      ['de más', 1000, 600],
      ['de menos', 300, 500],
    ] as const)(
      'la misma llave, %s: la ficha de ahora sin escribir nada, aunque hoy diga otra cifra; a la vez, también',
      async (...caso) => {
        const [, dice, fue] = caso
        const id = await encargo(2000)
        const cobro = await abono(id, dice, 2000)
        const p = cifras(dice, fue)
        const igual = () => corregirAbono(v, id, cobro, p, quien())
        const [una, otra] = await cruzar(prisma, igual, igual, /WITH RECURSIVE/)
        expect([una, otra].map(f => f.money!.received)).toEqual([fue, fue])
        await corregir(id, cobro, fue, 450)
        const antes = await fotoQuieta()
        expect((await igual()).money).toMatchObject({ received: 450 })
        await cancelar(id)
        expect(await igual()).toMatchObject({ status: 'CANCELLED' })
        expect(loQueCambio(antes, await fotoQuieta()).map(c => c.tabla)).toEqual(['WorkOrder'])
      },
    )

    it('la misma llave con otra cifra, otro abono u otro encargo: 409', async () => {
      const [id, ajeno] = [await encargo(), await encargo()]
      const [cobro, otro, deAjeno] = [await abono(id, 300, 1000), await abono(id, 300, 700), await abono(ajeno, 300, 1000)]
      const moneyKey = randomUUID()
      await corregir(id, cobro, 300, 400, { moneyKey })
      const con = (de: string, dice: number, fue: number, suyo = id) =>
        sinEscribir(() => corregir(suyo, de, dice, fue, { moneyKey }), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
      await con(cobro, 300, 450)
      await con(cobro, 400, 500) // la misma diferencia, y no es la misma corrección
      await con(otro, 300, 400)
      await con(deAjeno, 300, 400, ajeno)
      // Ni la de otra cosa.
      const deOtraCosa = randomUUID()
      await abono(id, 100, 300, 'BANK_TRANSFER', { moneyKey: deOtraCosa })
      await sinEscribir(() => corregir(id, otro, 300, 400, { moneyKey: deOtraCosa }), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
    })

    it('bajar más de lo que cabe en uno solo: dice hasta cuánto primero', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      await corregir(id, cobro, 300, 500)
      await sinEscribir(() => corregir(id, cobro, 500, 100), {
        ...IMPORTE,
        message: 'Corrige primero a $200.00.',
        details: { suggested: 200 },
      })
      await corregir(id, cobro, 500, 200) // los $300 del original
      expect((await corregir(id, cobro, 200, 0)).money).toMatchObject({ received: 0, remaining: 1000 })
    })

    it('igual al de hoy, o por debajo de lo que ya se le regresó: 400', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      await regresar(id, cobro, 500, 200)
      expect(await entro(cobro)).toEqual([500, 200]) // lo regresado sí entró
      await sinEscribir(() => corregir(id, cobro, 500, 500), IMPORTE)
      const message = 'De este abono ya le regresaste $200.00. Escribe $200.00 o más.'
      await sinEscribir(() => corregir(id, cobro, 500, 150), { ...IMPORTE, message, details: { suggested: 200 } })
      expect((await corregir(id, cobro, 500, 200)).money).toMatchObject({ received: 0, remaining: 1000 })
    })

    it('sólo lo anotado a mano: lo de la terminal sí entró, se regresa', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const mas = { processorData: {}, fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV' } as const
      const abonos = [{ importe: 500, metodo: 'CREDIT_CARD' as const, cuando: new Date(), mas }]
      await cuentaDeEncargo(fila, { total: 1000, abonos })
      const [{ id: cobro }] = await pagos(id, 'REGULAR')
      await sinEscribir(() => corregir(id, cobro, 500, 400), { statusCode: 400 })
      await sinEscribir(() => corregir(id, cobro, 500, 600), { statusCode: 400 })
      expect((await regresar(id, cobro, 500, 100)).money).toMatchObject({ received: 400 })
    })

    it('el abono tiene que ser de ese encargo, y una devolución no se corrige', async () => {
      const [id, ajeno] = [await encargo(), await encargo()]
      const deAjeno = await abono(ajeno, 300, 1000)
      const NO_ESTA = { statusCode: 404, message: 'No encontramos ese abono en este encargo.' }
      await sinEscribir(() => corregir(id, deAjeno, 300, 100), NO_ESTA)
      await sinEscribir(() => corregirAbono('otra-sucursal', ajeno, deAjeno, cifras(300, 100), quien()), NO_ESTA)
      await sinEscribir(() => corregir(id, 'no-existe', 300, 100), NO_ESTA)
      await regresar(ajeno, deAjeno, 300, 100)
      await sinEscribir(async () => corregir(ajeno, (await pagos(ajeno, 'REFUND'))[0].id, 100, 50), NO_ESTA)
    })

    it('cancelado: no se corrige', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      await cancelar(id)
      await sinEscribir(() => corregir(id, cobro, 1000, 100), CERRADO)
      await sinEscribir(() => corregir(id, cobro, 1000, 1100), CERRADO)
    })

    it('si en medio se le regresa una parte, la corrección recibe 409', async () => {
      const id = await encargo()
      const cobro = await abono(id, 500, 1000)
      const [, error] = await cruzar(
        prisma,
        () => regresar(id, cobro, 500, 200),
        () => corregir(id, cobro, 500, 100).catch(e => e),
        /WITH RECURSIVE/,
      )
      expect(error).toMatchObject(CAMBIO)
      expect(await entro(cobro)).toEqual([500, 200])
    })

    it('si se cancela justo antes de guardarlo, tampoco', async () => {
      const id = await encargo()
      const cobro = await abono(id, 1000, 1000)
      const cancela = () =>
        conEncargo(v, id, { conCuenta: true }, tx => tx.workOrder.update({ where: { id }, data: { status: 'CANCELLED' } }))
      const [, error] = await cruzar(prisma, cancela, () => corregir(id, cobro, 1000, 100).catch(e => e), /"WorkOrder"/)
      expect(error).toMatchObject(CERRADO)
      expect(await pagos(id, 'REFUND')).toEqual([])
    })

    it('con el id de una corrección se corrige su original, también si cayó en el Adicional', async () => {
      const id = await encargo()
      const cobro = await abono(id, 600, 1000)
      await abono(id, 400, 400)
      const { id: abierta } = await adicional(id, 400)
      const { money } = await corregir(id, cobro, 600, 700)
      const [suma] = money!.movements
      expect(suma).toMatchObject({ kind: 'PAYMENT', amount: 100, orderId: abierta })
      await sinEscribir(() => corregir(id, cobro, 600, 700), CAMBIO) // ya entraron $700, aunque en su cuenta diga $600
      await corregir(id, suma.id, 700, 650)
      expect(await entro(cobro)).toEqual([650, 0])
      const [resta] = await pagos(id, 'REFUND')
      expect(resta).toMatchObject({ orderId: abierta, reopenedAmount: D(50) })
      expect((await corregir(id, resta.id, 650, 660)).money).toMatchObject({ received: 1060, remaining: 340 })
      expect(await entro(suma.id)).toEqual([660, 0])
    })
  })

  describe('ya entregado', () => {
    const comoQuedo = async (id: string) => {
      const { creditDueOn, orders } = await prisma.workOrder.findUniqueOrThrow({
        where: { id },
        include: { orders: { orderBy: { createdAt: 'asc' } } },
      })
      return { dia: creditDueOn?.toISOString().slice(0, 10), fiadas: orders.map(o => o.payLater) }
    }
    it.each([
      ['que todavía debía', 500, [true]],
      ['que ya estaba pagado', 1000, [false, true]],
    ])('uno %s: pide el día en que lo paga, y queda como cuenta por cobrar', async (_, pagado, fiadas) => {
      const id = await encargo()
      const cobro = await abono(id, pagado, 1000)
      await entregar(id)
      await sinEscribir(() => corregir(id, cobro, pagado, 100), SIN_DIA)
      await sinEscribir(() => corregir(id, cobro, pagado, 100, { dueOn: '2026-01-15' }), { statusCode: 400, code: 'WORK_ORDER_DUE_ON' })
      await corregir(id, cobro, pagado, 100, { dueOn: '2099-03-01' })
      expect(await comoQuedo(id)).toEqual({ dia: '2099-03-01', fiadas })
      expect(await corregidos(id)).toMatchObject([{ before: pagado, after: 100, dueOn: '2099-03-01' }])
    })

    it('de menos no pide día: debe menos que antes', async () => {
      const id = await encargo()
      const cobro = await abono(id, 300, 1000)
      await entregar(id)
      expect((await corregir(id, cobro, 300, 500, { dueOn: '2099-03-01' })).money).toMatchObject({ remaining: 500 })
      expect(await comoQuedo(id)).toEqual({ dia: undefined, fiadas: [false] })
    })
  })

  describe('«Todavía lo debe»', () => {
    /** Pagado completo, y se le regresaron $400 que nadie volvió a deber. */
    const devuelto = async () => {
      const id = await encargo()
      await regresar(id, await abono(id, 1000, 1000), 1000, 400)
      return { id, devolucion: (await pagos(id, 'REFUND'))[0].id }
    }
    const seOfrece = async (id: string) => (await ficha(id)).money!.movements.map(m => m.stillOwedAvailable)

    it('abre el Adicional por ese importe, una sola vez', async () => {
      const { id, devolucion } = await devuelto()
      expect(await seOfrece(id)).toEqual([true, false])
      const { version } = await ficha(id)
      const despues = await debe(id, devolucion)
      expect(despues.version).toBe(version + 1)
      expect(despues.money).toMatchObject({ received: 600, remaining: 400 })
      expect(despues.money!.accounts[1]).toMatchObject({ folio: 'E-0001-2', state: 'OPEN', total: 400 })
      expect(await delHistorial(id, 'WORK_ORDER_STILL_OWED')).toEqual([{ folio: 'E-0001', quoteNumber: 1, amount: 400 }])
      expect(await seOfrece(id)).toEqual([false, false])
      await sinEscribir(() => debe(id, devolucion), { statusCode: 409 })
      await sinEscribir(() => todaviaLoDebe(v, id, devolucion, { expectedVersion: version }, quien()), CAMBIO)
    })

    it('dos a la vez: uno solo', async () => {
      const { id, devolucion } = await devuelto()
      const { version } = await ficha(id)
      const igual = () => todaviaLoDebe(v, id, devolucion, { expectedVersion: version }, quien())
      const [, otra] = await cruzar(prisma, igual, () => igual().catch(e => e), /"WorkOrder"/)
      expect(otra).toMatchObject(CAMBIO)
      expect((await ficha(id)).money).toMatchObject({ remaining: 400 })
    })

    it('la propina que se le regresó no se debe', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const cobro = { importe: 1000, propina: 100, metodo: 'CREDIT_CARD', cuando: new Date() } as const
      await cuentaDeEncargo(fila, { total: 1000, abonos: [cobro], pagadaEn: new Date() })
      await regresar(id, (await pagos(id, 'REGULAR'))[0].id, 1100, 1100)
      expect((await debe(id, (await pagos(id, 'REFUND'))[0].id)).money).toMatchObject({ remaining: 1000 })
      // Y si fue sólo propina, no hay nada que deber.
      const otro = await encargo()
      const suya = await prisma.workOrder.findUniqueOrThrow({ where: { id: otro } })
      await cuentaDeEncargo(suya, { total: 1000, abonos: [cobro], pagadaEn: new Date() })
      const [{ id: cobrado }] = await pagos(otro, 'REGULAR')
      await regresar(otro, cobrado, 1100, 1000)
      await regresar(otro, cobrado, 100, 100)
      expect(await seOfrece(otro)).toEqual([false, true, false])
      await sinEscribir(async () => debe(otro, (await pagos(otro, 'REFUND'))[1].id), { statusCode: 400 })
    })

    it('lo que ya volvió a deberse, o la corrección de una pagada: 400', async () => {
      const id = await encargo()
      await regresar(id, await abono(id, 500, 1000), 500, 200)
      await sinEscribir(async () => debe(id, (await pagos(id, 'REFUND'))[0].id), { statusCode: 400 })

      const pagada = await encargo()
      await corregir(pagada, await abono(pagada, 1000, 1000), 1000, 100)
      await sinEscribir(async () => debe(pagada, (await pagos(pagada, 'REFUND'))[0].id), { statusCode: 400 })
      expect([await seOfrece(id), await seOfrece(pagada)]).toEqual([
        [false, false],
        [false, false],
      ])
    })

    it('en un cancelado, 409, y la ficha no lo ofrece', async () => {
      const { id, devolucion } = await devuelto()
      await cancelar(id)
      await sinEscribir(() => debe(id, devolucion), CERRADO)
      expect(await seOfrece(id)).toEqual([false, false])
    })

    it('un cambio de precio en medio no lo olvida', async () => {
      const { id, devolucion } = await devuelto()
      const { id: abierta } = await adicional(id, 250)
      expect(await seOfrece(id)).toEqual([true, false])
      expect((await debe(id, devolucion)).money!.accounts[1]).toMatchObject({ orderId: abierta, total: 650, remaining: 650 })
      await adicional(id, 50)
      await sinEscribir(() => debe(id, devolucion), { statusCode: 409 })
    })

    it('tiene que ser una devolución de ese encargo', async () => {
      const { id, devolucion } = await devuelto()
      const otro = await encargo()
      await sinEscribir(() => debe(otro, devolucion), { statusCode: 404 })
      await sinEscribir(async () => debe(id, (await pagos(id, 'REGULAR'))[0].id), { statusCode: 404 })
    })

    it('ya entregado, pide el día en que lo paga', async () => {
      const { id, devolucion } = await devuelto()
      await entregar(id)
      await sinEscribir(() => debe(id, devolucion), SIN_DIA)
      await debe(id, devolucion, { dueOn: '2099-03-01' })
      const { creditDueOn } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      expect(creditDueOn).toEqual(new Date('2099-03-01T00:00:00.000Z'))
      expect(await prisma.order.count({ where: { workOrderId: id, payLater: true } })).toBe(1)
      expect(await delHistorial(id, 'WORK_ORDER_STILL_OWED')).toMatchObject([{ amount: 400, dueOn: '2099-03-01' }])
    })
  })

  describe('puntos y sellos, con un sello al día como nace el programa', () => {
    let clienta = ''
    beforeEach(async () => {
      await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } }) // los puntos piden un plan de pago
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 1 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
      clienta = await cliente(v)
    })
    const premios = async () => {
      const { loyaltyPoints } = await prisma.customer.findUniqueOrThrow({ where: { id: clienta } })
      const { _sum } = await prisma.stampEvent.aggregate({
        where: { venueId: v, stampCard: { customerId: clienta } },
        _sum: { quantity: true },
      })
      return { puntos: loyaltyPoints, sellos: _sum.quantity ?? 0 }
    }

    /** El sello se quita en segundo plano, como en toda devolución: aquí se espera. */
    const sinSuSello = async (id: string) => reverseStampForOrder(v, (await pagos(id, 'REFUND'))[0].orderId!)

    it('pagada $1,000, corregida a $100 y pagado el Adicional: 1,000 puntos y un sello', async () => {
      const id = await encargo(1000, clienta)
      const cobro = await abono(id, 1000, 1000)
      expect(await premios()).toEqual({ puntos: 1000, sellos: 1 })
      await corregir(id, cobro, 1000, 100)
      const [{ id: devolucion }] = await pagos(id, 'REFUND')
      await quitarPuntosPorReembolso(v, devolucion)
      await sinSuSello(id)
      expect(await premios()).toEqual({ puntos: 100, sellos: 0 })
      await abono(id, 900, 900)
      await quitarPuntosPorReembolso(v, devolucion)
      await sinSuSello(id)
      expect(await premios()).toEqual({ puntos: 1000, sellos: 1 })
    })

    it('corregida a $0 y anotada otra vez con su forma de pago: un sello', async () => {
      const id = await encargo(1000, clienta)
      await corregir(id, await abono(id, 1000, 1000), 1000, 0)
      await sinSuSello(id)
      expect(await premios()).toMatchObject({ sellos: 0 })
      await abono(id, 1000, 1000, 'CREDIT_CARD')
      expect(await premios()).toMatchObject({ sellos: 1 })
    })

    it('dos encargos pagados el mismo día: un sello, también si uno se corrigió', async () => {
      const [uno, dos] = [await encargo(1000, clienta), await encargo(500, clienta)]
      const cobro = await abono(uno, 1000, 1000)
      await abono(dos, 500, 500)
      expect(await premios()).toMatchObject({ sellos: 1 })
      await corregir(uno, cobro, 1000, 100)
      await sinSuSello(uno)
      await abono(uno, 900, 900)
      await abono(await encargo(300, clienta), 300, 300)
      expect(await premios()).toMatchObject({ sellos: 1 })
    })

    it('un sello cuya venta se borró sigue contando como el de hoy', async () => {
      const { id: stampCardId } = await prisma.stampCard.create({
        data: { venueId: v, customerId: clienta, cycle: 1, stampsRequired: 7, stampsEarned: 1 },
      })
      await prisma.stampEvent.create({ data: { venueId: v, stampCardId, type: 'EARN' } })
      await abono(await encargo(1000, clienta), 1000, 1000)
      expect(await premios()).toMatchObject({ sellos: 1 })
    })

    it('una venta normal devuelta y vuelta a cobrar el mismo día: la segunda da su sello, y una tercera ya no (D11)', async () => {
      const vender = async () => {
        const importes = { contratoDePrecio: 'IVA_INCLUIDO', subtotal: 900, taxAmount: 0, total: 900, remainingBalance: 0 } as const
        const { id: orderId } = await prisma.order.create({
          data: {
            venueId: v,
            customerId: clienta,
            orderNumber: randomUUID(),
            paymentStatus: 'PAID',
            status: 'COMPLETED',
            paidAmount: 900,
            ...importes,
          },
        })
        const dinero = { amount: 900, netAmount: 900, feePercentage: 0, feeAmount: 0, method: 'BANK_TRANSFER' } as const
        const { id: paymentId } = await prisma.payment.create({
          data: { venueId: v, orderId, status: 'COMPLETED', type: 'REGULAR', fundsFlow: 'EXTERNAL_RECORDED', ...dinero },
        })
        return { orderId, paymentId }
      }
      const primera = await vender()
      expect(await grantStamp(v, clienta, primera.orderId)).toMatchObject({ granted: true })
      await issueRefund({ venueId: v, paymentId: primera.paymentId, amount: 90_000, reason: 'OTHER', staffId })
      await reverseStampForOrder(v, primera.orderId)
      expect(await premios()).toMatchObject({ sellos: 0 })
      const segunda = await vender()
      expect(await grantStamp(v, clienta, segunda.orderId)).toMatchObject({ granted: true })
      expect(await premios()).toMatchObject({ sellos: 1 })
      const tercera = await vender()
      expect(await grantStamp(v, clienta, tercera.orderId)).toEqual({ granted: false, reason: 'DAILY_LIMIT_REACHED' })
    })
  })

  it('una venta normal se devuelve igual que siempre', async () => {
    const importes = { contratoDePrecio: 'IVA_INCLUIDO', subtotal: 900, taxAmount: 0, total: 900, remainingBalance: 0 } as const
    const order = await prisma.order.create({
      data: { venueId: v, orderNumber: randomUUID(), paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: 900, ...importes },
    })
    const dinero = { amount: 900, netAmount: 900, feePercentage: 0, feeAmount: 0, method: 'CASH', fundsFlow: 'CASH_DRAWER' } as const
    const { id: paymentId } = await prisma.payment.create({
      data: { venueId: v, orderId: order.id, status: 'COMPLETED', type: 'REGULAR', ...dinero },
    })
    const { id: shiftId } = await prisma.shift.create({ data: { venueId: v, staffId, startTime: new Date(), totalSales: 900 } })
    await issueRefund({ venueId: v, paymentId, amount: 10_000, reason: 'OTHER', staffId })
    const fila = await prisma.payment.findFirstOrThrow({ where: { venueId: v, type: 'REFUND' } })
    expect(fila).toMatchObject({ shiftId, posRawData: { cajaAlGuardar: 'NINGUNA' } })
    expect(fila.processorData).not.toHaveProperty('correccion')
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: shiftId } })).totalSales)).toBe(800)
  })
})
