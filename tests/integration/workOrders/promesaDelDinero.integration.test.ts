import { randomUUID } from 'crypto'
import request from 'supertest'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { fetchOrdersForExport } from '@/services/dashboard/order.dashboard.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'
import { COBROS_COLUMNAS } from '@/services/exports/exportadores/cobros.exportador'
import { ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'
import { closeSession, getHistory, openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import * as listaDeLaTerminal from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import type { FichaVista } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { loQueNoCuadra } from '../../__helpers__/cuadreDeEncargos'
import { alta, borrador, escenarioDeEncargos, pieza, ponerSuHora } from '../../__helpers__/encargos'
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
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120_000)

/** Sin cambio de horario. Los días de negocio cortan a las 4:00. */
const [ZONA, DESFASE, FONDO] = ['America/Mexico_City', '-06:00', 1000]

/**
 * Encargos, bloque 1a-3a, tarea 12: la promesa completa, pedida por la app como la pide el panel. Lo que se espera está escrito a mano.
 * Lo que mueve dinero se pide siempre dos veces con la misma llave, como si la primera respuesta se hubiera perdido.
 */
describe('Encargos: la promesa del dinero, de cotizar a entregar', () => {
  const { sucursal, persona, cliente, ajustar, limpiar } = escenarioDeEncargos()
  const antes = process.env.WORK_ORDERS_AVAILABLE
  const sucursales: string[] = []
  let minimas: jest.SpyInstance
  beforeAll(() => {
    process.env.WORK_ORDERS_AVAILABLE = 'true'
    minimas = jest.spyOn(listaDeLaTerminal, 'versionConCuentasPorCobrar').mockReturnValue({ PAX: 1 })
  })
  afterAll(async () => {
    minimas.mockRestore()
    if (antes === undefined) delete process.env.WORK_ORDERS_AVAILABLE
    else process.env.WORK_ORDERS_AVAILABLE = antes
    for (const venueId of sucursales) {
      await prisma.cashDrawerEvent.deleteMany({ where: { venueId } })
      await prisma.cashDrawerSession.deleteMany({ where: { venueId } })
      await limpiarNegocioDePrueba(venueId)
      await prisma.terminal.deleteMany({ where: { venueId } })
    }
    await limpiar()
  })

  /** Una sucursal, y lo que su encargada hace desde el panel. */
  const negocio = async () => {
    const v = await sucursal(ZONA)
    sucursales.push(v)
    const staffId = await persona(v)
    const { organizationId } = await prisma.venue.update({ where: { id: v }, data: { status: 'ACTIVE', seatCapExempt: true } })
    await prisma.staffOrganization.create({ data: { staffId, organizationId, role: 'MEMBER', isPrimary: true, isActive: true } })
    const { id: terminalId } = await prisma.terminal.create({
      data: { venueId: v, name: 'Terminal', type: 'TPV_ANDROID', brand: 'PAX', status: 'ACTIVE' },
    })
    await prisma.terminalHealth.create({
      data: {
        ...{
          venueId: v,
          terminalId,
          appVersionCode: 9,
          appVersion: '2.0.0',
          blumonEnv: 'SANDBOX',
          uptimeMinutes: 1,
          timestamp: new Date(),
        },
        ...{ healthScore: 100, memoryTotalMB: 1, memoryAvailableMB: 1, memoryUsagePercent: 1, socketConnected: true, online: true },
        ...{ storageTotalMB: 1, storageAvailableMB: 1, storageUsagePercent: 1, manufacturer: 'x', model: 'x', osVersion: 'x' },
      },
    })

    const Authorization = `Bearer ${generateAccessToken(staffId, organizationId, v, 'MANAGER')}`
    const pide = async (metodo: 'get' | 'post' | 'put', ruta: string, cuerpo?: object): Promise<FichaVista> => {
      const r = await request(app)[metodo](`/api/v1/dashboard/venues/${v}/work-orders${ruta}`).set({ Authorization }).send(cuerpo)
      if (r.status >= 300) throw new Error(`${metodo} ${ruta}: ${r.status} ${JSON.stringify(r.body)}`)
      return r.body
    }
    /** Con la misma llave, la segunda vez no mueve nada. */
    const mueve = async (ruta: string, cuerpo: object) => {
      const pedido = { moneyKey: randomUUID(), ...cuerpo }
      await pide('post', ruta, pedido)
      return pide('post', ruta, pedido)
    }
    const deLaLiga = async (token: string, metodo: 'get' | 'post' = 'get', cuerpo?: object) => {
      const url = `/api/v1/public/work-orders/${token}${metodo === 'post' ? '/approve' : ''}`
      const r = await request(app)[metodo](url).send(cuerpo)
      if (r.status !== 200) throw new Error(`${metodo} la liga: ${r.status} ${JSON.stringify(r.body)}`)
      return r.body.data
    }
    const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })

    /** Lo cotiza, lo manda, y el cliente lo abre y lo aprueba en su teléfono. */
    const encargo = async (total: number) => {
      const { id } = await pide('post', '', alta(await cliente(v), { draft: precio(total) }))
      const ve = () => pide('get', `/${id}`)
      const { publicToken: token } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const seManda = async (quoteNumber: number) => {
        await pide('post', `/${id}/send`, { expectedVersion: (await ve()).version })
        await deLaLiga(token, 'post', { quoteNumber, name: 'Ana' })
      }
      await seManda(1)
      const laCuenta = async () => (await ve()).money!.accounts.find(a => a.state === 'OPEN')!.orderId
      const conVersion = async (ruta: string, cuerpo: object = {}) =>
        pide('post', `/${id}${ruta}`, { expectedVersion: (await ve()).version, ...cuerpo })
      return {
        abona: async (amount: number, method: string) =>
          mueve(`/${id}/payments`, { amount, method, expectedRemaining: (await ve()).money!.remaining }),
        /** De su primer abono. */
        regresa: async (amount: number, how: string) => {
          const primero = (await ve()).money!.movements.filter(m => m.kind === 'PAYMENT').pop()!
          return mueve(`/${id}/payments/${primero.id}/refund`, { amount, how, seenRefundable: primero.refundable })
        },
        /** «Lo anoté mal», de su primer abono. */
        corrige: async (actualAmount: number) => {
          const primero = (await ve()).money!.movements.filter(m => m.kind === 'PAYMENT').pop()!
          return mueve(`/${id}/payments/${primero.id}/correct`, { actualAmount, seenAmount: primero.enteredAmount })
        },
        /** La manda a la terminal, y la terminal cobra. */
        conTarjeta: async (importe: number) => {
          await conVersion('/terminal', { expectedRemaining: (await ve()).money!.remaining })
          const [orderId, llave] = [await laCuenta(), randomUUID()]
          const cobro = {
            ...{ venueId: v, staffId, amount: importe * 100, tip: 0, status: 'COMPLETED', method: 'CREDIT_CARD', source: 'TPV' },
            ...{ splitType: 'FULLPAYMENT', authorizationNumber: '123456', referenceNumber: llave, idempotencyKey: llave },
            ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
          } as unknown as Parameters<typeof recordOrderPayment>[2]
          for (let vez = 0; vez < 2; vez++) await recordOrderPayment(v, orderId, cobro, staffId)
          if ((await ve()).money!.remaining) await pide('post', `/${id}/terminal/remove`)
        },
        creceA: async (total: number) => {
          await pide('put', `/${id}/draft`, { expectedVersion: (await ve()).version, draft: precio(total) })
          await seManda(2)
        },
        entrega: async () => {
          const expectedRemaining = (await ve()).money!.remaining
          return conVersion('/deliver', { expectedRemaining, ...(expectedRemaining && { dueOn: '2099-03-01' }) })
        },
        perdona: async () => conVersion('/forgive', { amount: (await ve()).money!.remaining, reason: 'Cliente de siempre' }),
        cancela: async (keep: number) => conVersion('/cancel', { reason: 'Ya no lo quiso', keep }),
        /** Lo que lee la encargada y lo que lee el cliente: acordado, recibido y lo que falta. */
        dice: async () => {
          const { money: m } = await ve()
          const liga = await deLaLiga(token)
          expect([liga.received, liga.remaining]).toEqual([m!.received, m!.remaining])
          return [m!.agreed, m!.received, m!.remaining]
        },
      }
    }

    const vende = async (total: number) => {
      const { id } = await prisma.order.create({
        data: {
          ...{ venueId: v, orderNumber: `V-${total}`, contratoDePrecio: 'IVA_INCLUIDO', subtotal: total, taxAmount: 0, total },
          ...{ remainingBalance: total, servedById: staffId },
          items: { create: { productName: 'Collar', quantity: 1, unitPrice: total, taxAmount: 0, total } },
        },
      })
      await payCashOrder(v, id, { amount: total * 100, tip: 0, staffId, idempotencyKey: randomUUID() })
    }

    // ── Los días y lo que dicen sus pantallas ──────────────────────────────────────────────────────────────────────────────────────────

    const rango = (desde: string, hasta: string) => {
      const [startDate, ultimo] = [desde, hasta].map(d => new Date(`${d}T04:00:00.000${DESFASE}`))
      return { startDate: startDate.toISOString(), endDate: new Date(+ultimo + 86_400_000 - 1).toISOString() }
    }
    /** «Ya recibido antes» viene en positivo; la pantalla lo resta. */
    const resumen = async (desde: string, hasta = desde) => {
      const { summary: s } = await getSalesSummary(v, { ...rango(desde, hasta), timezone: ZONA, diaDeNegocio: true, includePrepaid: true })
      return { abonos: s.workOrderPayments, ventas: s.netSales, yaRecibido: s.workOrderPaymentsApplied, neto: s.totalCollected }
    }
    const cajas = new Map<string, { caja: string; turno: string }>()
    /** Cuánto dice el corte que debe haber, sin el fondo. */
    const enCaja = async (dia: string) => {
      const [{ expectedAmount }] = (await getHistory(v, 1, 1, { sesionId: cajas.get(dia)!.caja })).sessions
      return expectedAmount! - FONDO
    }
    /** Abre la caja, pasa lo de ese día y la cierra contando `efectivo`. Después se lleva todo a su fecha. */
    const elDia = async (dia: string, efectivo: number, ...pasa: (() => Promise<unknown>)[]) => {
      const hechas: { desde: Date; hora: string }[] = []
      const aLas = <T>(hora: string, accion: () => Promise<T>) => (hechas.push({ desde: new Date(), hora: `${dia} ${hora}` }), accion())
      const quien = { venueId: v, staffId, staffName: 'Persona Prueba' }
      const { id: caja } = await aLas('09:00', () => openSession({ ...quien, startingAmount: FONDO, deviceName: 'Caja' }))
      for (const [i, accion] of pasa.entries()) await aLas(`${10 + i}:00`, accion)
      const { id: turno } = await prisma.shift.findFirstOrThrow({ where: { venueId: v, endTime: null } })
      const corte = await aLas('20:00', () => closeSession({ ...quien, sessionId: caja, actualAmount: FONDO + efectivo }))
      expect({ dia, ...corte }).toMatchObject({ dia, overShort: 0 })
      await ponerSuHora(v, DESFASE, hechas)
      cajas.set(dia, { caja, turno })
      expect(await loQueNoCuadra(v)).toEqual([])
    }
    return { v, encargo, vende, elDia, resumen, rango, enCaja, cajas }
  }

  it('un anillo de $1,000: la tabla de la promesa, por día y por semana, y lo aprobado no cambia si cambian los ajustes', async () => {
    const { v, encargo, elDia, resumen, enCaja } = await negocio()
    const [LUNES, VIERNES, SABADO] = ['2026-10-05', '2026-10-09', '2026-10-10']
    let anillo!: Awaited<ReturnType<typeof encargo>>

    await elDia(
      LUNES,
      300,
      async () => void (anillo = await encargo(1000)),
      () => anillo.abona(300, 'CASH'),
    )
    expect(await anillo.dice()).toEqual([1000, 300, 700])
    const elLunes = { abonos: 300, ventas: 0, yaRecibido: 0, neto: 0 }
    expect([await resumen(LUNES), await enCaja(LUNES)]).toEqual([elLunes, 300])

    await ajustar(v, { ivaTratamiento: 'IVA_8', depositPercent: 0, validityDays: 1 })
    expect(await anillo.dice()).toEqual([1000, 300, 700])

    await elDia(VIERNES, 0, () => anillo.abona(700, 'CREDIT_CARD'), anillo.entrega)
    expect(await anillo.dice()).toEqual([1000, 1000, 0])
    const elViernes = { abonos: 0, ventas: 1000, yaRecibido: 300, neto: 700 }
    expect([await resumen(VIERNES), await enCaja(VIERNES)]).toEqual([elViernes, 0])
    const { items } = await prisma.order.findFirstOrThrow({ where: { venueId: v, paymentStatus: 'PAID' }, include: { items: true } })
    expect(items.map(i => i.ivaTratamiento)).toEqual(['IVA_16'])

    await elDia(SABADO, -100, () => anillo.regresa(100, 'CASH'))
    expect(await anillo.dice()).toEqual([1000, 900, 0])
    const elSabado = { abonos: 0, ventas: -100, yaRecibido: 0, neto: -100 }
    expect([await resumen(SABADO), await enCaja(SABADO)]).toEqual([elSabado, -100])

    // La semana de un jalón, y cada día otra vez: lo de después no le movió nada a lo de antes.
    expect(await resumen('2026-10-05', '2026-10-11')).toEqual({ abonos: 300, ventas: 900, yaRecibido: 300, neto: 600 })
    expect([await resumen(LUNES), await resumen(VIERNES)]).toEqual([elLunes, elViernes])
    expect([await enCaja(LUNES), await enCaja(VIERNES)]).toEqual([300, 0])
  })

  it('un pastel, un coche que crece a media obra y los que quedaron pendientes: noviembre no le cambia nada a octubre', async () => {
    const { v, encargo, vende, elDia, resumen, rango, enCaja, cajas } = await negocio()
    type Encargo = Awaited<ReturnType<typeof encargo>>
    const e = {} as Record<'pastel' | 'coche' | 'anillo' | 'vestido' | 'letrero', Encargo>
    const nace = (cual: keyof typeof e, total: number) => async () => void (e[cual] = await encargo(total))

    await elDia(
      '2026-10-05',
      580,
      nace('pastel', 580),
      () => e.pastel.abona(580, 'CASH'),
      () => e.pastel.entrega(),
    )
    await elDia('2026-10-06', 0, nace('coche', 8000), () => e.coche.abona(8000, 'BANK_TRANSFER'))
    expect(await e.coche.dice()).toEqual([8000, 8000, 0])
    await elDia(
      '2026-10-07',
      0,
      () => e.coche.creceA(11_500),
      () => e.coche.conTarjeta(1500),
    )
    expect(await e.coche.dice()).toEqual([11_500, 9500, 2000])
    await elDia('2026-10-08', 300, nace('anillo', 1000), () => e.anillo.abona(300, 'CASH'))
    await elDia('2026-10-09', 0, nace('vestido', 2000), () => e.vestido.abona(900, 'BANK_TRANSFER'))
    await elDia(
      '2026-10-12',
      400,
      nace('letrero', 700),
      () => e.letrero.abona(400, 'CASH'),
      () => e.letrero.entrega(),
    )
    expect(await e.letrero.dice()).toEqual([700, 400, 300])
    await elDia('2026-10-13', 200, () => vende(200))

    /** Todo lo que alguien pudo imprimir de octubre: el mes, cada día, cada corte, cada turno, y las ventas y los cobros renglón por renglón. */
    const DIAS = [...cajas.keys()]
    const renglones = <F>(columnas: { label: string; value: (fila: F) => unknown }[], filas: F[]) =>
      filas.map(f => Object.fromEntries(columnas.map(c => [c.label, c.value(f)])))
    const octubre = async () => {
      const filtro = rango('2026-10-01', '2026-10-31') as Parameters<typeof fetchPaymentsForExport>[1]
      return {
        mes: await resumen('2026-10-01', '2026-10-31'),
        dias: await Promise.all(DIAS.map(d => resumen(d))),
        cajas: await Promise.all(DIAS.map(enCaja)),
        turnos: await Promise.all(DIAS.map(d => getShiftById(v, cajas.get(d)!.turno))),
        cierres: await Promise.all(DIAS.map(d => getEndOfDaySummary(v, new Date(`${d}T12:00:00${DESFASE}`), false, true))),
        ventas: renglones(ORDENES_COLUMNAS, await fetchOrdersForExport(v, filtro as Parameters<typeof fetchOrdersForExport>[1], 100)),
        cobros: renglones(COBROS_COLUMNAS, await fetchPaymentsForExport(v, filtro, 100)),
      }
    }
    const era = await octubre()
    expect(era.mes).toEqual({ abonos: 3100, ventas: 8780, yaRecibido: 0, neto: 8780 })
    expect(era.ventas.map(f => f.Total).sort()).toEqual([200, 580, 8000])
    expect(era.cobros.map(f => f.Total).sort()).toEqual([1500, 200, 300, 400, 580, 8000, 900])

    // Liquidar, corregir, cancelar, perdonar, y regresar dinero de una venta de octubre.
    await elDia(
      '2026-11-03',
      0,
      () => e.coche.corrige(7800),
      async () => expect(await e.coche.dice()).toEqual([11_500, 9300, 2200]),
      () => e.coche.conTarjeta(2200),
      () => e.coche.entrega(),
    )
    expect(await e.coche.dice()).toEqual([11_500, 11_500, 0])
    await elDia(
      '2026-11-04',
      700,
      () => e.anillo.abona(700, 'CASH'),
      () => e.anillo.entrega(),
    )
    await elDia(
      '2026-11-05',
      0,
      () => e.vestido.regresa(600, 'BANK_TRANSFER'),
      () => e.vestido.cancela(300),
    )
    expect(await e.vestido.dice()).toEqual([2000, 300, 0])
    await elDia('2026-11-06', 0, () => e.letrero.perdona())
    expect(await e.letrero.dice()).toEqual([700, 400, 0])
    await elDia('2026-11-09', -80, () => e.pastel.regresa(80, 'CASH'))
    await elDia('2026-11-10', 150, () => vende(150))

    // Ventas: el coche 3,700 − 200, el anillo 1,000, el vestido 300, el letrero 400, el pastel − 80 y la normal 150.
    expect(await resumen('2026-11-01', '2026-11-30')).toEqual({ abonos: 0, ventas: 5270, yaRecibido: 3100, neto: 2170 })
    // Los dos meses juntos: todo lo vendido, y abonos más neto es todo lo que entró.
    expect(await resumen('2026-10-01', '2026-11-30')).toEqual({ abonos: 3100, ventas: 14_050, yaRecibido: 3100, neto: 10_950 })
    expect(await octubre()).toEqual(era)
  })
})
