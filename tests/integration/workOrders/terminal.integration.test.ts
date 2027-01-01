import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { getCustomers } from '@/services/dashboard/customer.dashboard.service'
import { getPayLaterAgingReport } from '@/services/dashboard/reports.dashboard.service'
import { abrirCasosDelVigilante, type CandidatoDelVigilante } from '@/services/moneyCases/casosDelVigilante'
import * as listaDeLaTerminal from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { abonar, mandarALaTerminal, quitarDeLaTerminal, terminalesQueSirven } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { cambiarLoRecibidoAntes } from '@/services/workOrders/cambioDePrecio'
import type { Actor } from '@/services/workOrders/candado'
import { aprobarPorLiga, aprobarPorPersonal, cancelar } from '@/services/workOrders/cotizacion.service'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { entregar, perdonar } from '@/services/workOrders/entregar.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { alta, borrador, escenarioDeEncargos, mover, pieza } from '../../__helpers__/encargos'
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

const { cuentasPorCobrar } = listaDeLaTerminal
const D = (n: number) => new Prisma.Decimal(n)
/** La versión desde la que cada marca cobra encargos. Sus números no son los mismos. */
const MINIMAS = { PAX: 147, NEXGO: 900 }

/** Cuántas filas de `TerminalHealth` leyó la base, según su plan: las que usó y las que tuvo que descartar. */
const latidosLeidos = (nodo: unknown): number => {
  if (!nodo || typeof nodo !== 'object') return 0
  const n = nodo as Record<string, any>
  const suyos = n['Relation Name'] === 'TerminalHealth' ? (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'] : 0
  return Object.values(n).reduce((suma: number, hijo) => suma + latidosLeidos(hijo), suyos)
}

/** Encargos, bloque 1a-3a, tarea 9: mandar lo que falta a la terminal y quitarlo de ahí. */
describe('Encargos: cobrar con la terminal', () => {
  const { sucursal, persona, cliente, ajustar, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''
  let minimas: jest.SpyInstance
  beforeEach(async () => {
    minimas = jest.spyOn(listaDeLaTerminal, 'versionConCuentasPorCobrar').mockReturnValue(MINIMAS)
    v = await sucursal()
    staffId = await persona(v)
    await terminal()
  })
  afterEach(async () => {
    minimas.mockRestore()
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: v } })
    await prisma.terminal.deleteMany({ where: { venueId: v } })
    await limpiarNegocioDePrueba(v)
  })
  afterAll(limpiar)

  /** Una PAX al día, prendida y con «Cobrar», salvo lo que se cambie. `app`: la versión que dice; `null` si nunca la ha dicho. */
  const terminal = async ({ app = MINIMAS.PAX, ...mas }: Partial<Prisma.TerminalUncheckedCreateInput> & { app?: number | null } = {}) => {
    const { id } = await prisma.terminal.create({
      data: { venueId: v, name: 'Terminal', type: 'TPV_ANDROID', brand: 'PAX', status: 'ACTIVE', ...mas },
    })
    if (app !== null) await diceSuVersion(id, app)
    return id
  }
  const latido = (terminalId: string, appVersionCode: number, createdAt = new Date()) => ({
    ...{
      venueId: v,
      terminalId,
      appVersionCode,
      createdAt,
      timestamp: createdAt,
      appVersion: '2.0.0',
      blumonEnv: 'SANDBOX',
      uptimeMinutes: 1,
    },
    ...{ healthScore: 100, memoryTotalMB: 1, memoryAvailableMB: 1, memoryUsagePercent: 1, socketConnected: true, online: true },
    ...{ storageTotalMB: 1, storageAvailableMB: 1, storageUsagePercent: 1, manufacturer: 'x', model: 'x', osVersion: 'x' },
  })
  const diceSuVersion = (terminalId: string, app: number) => prisma.terminalHealth.create({ data: latido(terminalId, app) })

  const quien = (): Actor => ({ staffId, verCostos: false, verLiga: true, devolver: true, fiar: true, sacarEfectivo: true })
  const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
  const ana = (cambios: Parameters<typeof cliente>[1] = {}) => cliente(v, { firstName: 'Ana', lastName: null, ...cambios })
  const sinAprobar = async (total = 1000, customerId?: string, receivedBefore?: number) =>
    (await crearEncargo(v, alta(customerId ?? (await ana()), { draft: precio(total), receivedBefore }), quien())).id
  /** Aprobado y sin cuenta. */
  const encargo = async (...como: Parameters<typeof sinAprobar>) => {
    const id = await sinAprobar(...como)
    await aprobar(id)
    return id
  }
  const ficha = (id: string) => fichaDe(v, id, quien())
  const falta = async (id: string) => (await ficha(id)).money!.remaining
  const con = async (id: string) => ({ expectedVersion: (await ficha(id)).version, expectedRemaining: D(await falta(id)) })
  const abono = async (id: string, importe: number) => {
    const pesos = { amount: D(importe), expectedRemaining: D(await falta(id)) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())).money!.movements[0].id
  }
  const manda = async (id: string) => mandarALaTerminal(v, id, await con(id), quien())
  const quita = (id: string) => quitarDeLaTerminal(v, id, quien())
  const regresa = (id: string, cobro: string, visto: number, importe: number) =>
    regresarDinero(v, id, cobro, { moneyKey: randomUUID(), seenRefundable: D(visto), amount: D(importe), how: 'SAME' }, quien())
  const cancela = async (id: string, keep: number) =>
    cancelar(v, id, { expectedVersion: (await ficha(id)).version, reason: 'Ya no lo quiere', keep: D(keep) }, quien())
  const cuentas = (id: string) => prisma.order.findMany({ where: { workOrderId: id }, orderBy: { orderNumber: 'asc' } })
  /** Cuáles esperan en la terminal, por su folio. */
  const esperando = async (id: string) => (await cuentas(id)).filter(c => c.terminalRequestedAt).map(c => c.orderNumber)
  /** Cuántas cuentas por cobrar enseña el panel, y cuánto debe su único cliente. */
  const deudasEnElPanel = async () => [
    (await getPayLaterAgingReport(v)).summary.total_count,
    (await getCustomers(v, 1, 50)).data[0].pendingBalance,
  ]
  const pasos = async (id: string) =>
    (await historialDe(v, id, 1, 50)).events.filter(e => e.action.includes('TERMINAL')).map(e => [e.action, e.data])
  const sinEscribir = async (falla: () => Promise<unknown>, error: object) => {
    const antes = await fotoQuieta()
    await expect(falla()).rejects.toMatchObject(error)
    expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
  }
  const CAMBIO = { statusCode: 409, code: 'WORK_ORDER_CHANGED' }

  /** La terminal cobra con tarjeta, o intenta. */
  const cobraLaTerminal = (orderId: string, importe: number, status: 'COMPLETED' | 'FAILED' = 'COMPLETED', llave = randomUUID()) =>
    recordOrderPayment(
      v,
      orderId,
      {
        ...{ venueId: v, staffId, amount: importe * 100, tip: 0, status, method: 'CREDIT_CARD', source: 'TPV', splitType: 'FULLPAYMENT' },
        ...{ authorizationNumber: '123456', referenceNumber: llave, idempotencyKey: llave },
        ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
      } as unknown as Parameters<typeof recordOrderPayment>[2],
      staffId,
    )
  const vigilante = async () => {
    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '1 day' WHERE "venueId" = ${v}`
    const todos = await prisma.$queryRawUnsafe<CandidatoDelVigilante[]>(buildWatchdogSql().casos)
    return todos.filter(c => c.venue_id === v)
  }

  describe('mandarla', () => {
    it('abre la cuenta si no hay, y la terminal la ve como «E-0001 · Ana»: en la lista, al buscarla, en el conteo y al releerla', async () => {
      const id = await encargo(1000, await ana({ phone: '5540009876' }))
      expect(await cuentasPorCobrar(v, {})).toEqual({ cuentas: [], total: 0 })
      const { version } = await ficha(id)
      expect((await manda(id)).version).toBe(version + 1)

      const [cuenta, ...otras] = await cuentas(id)
      expect(otras).toEqual([])
      expect(cuenta).toMatchObject({ orderNumber: 'E-0001', paymentStatus: 'PENDING', payLater: false, createdById: staffId })
      const suya = { id: cuenta.id, orderNumber: 'E-0001', nombre: 'E-0001 · Ana', saldoCents: 100_000 }
      for (const filtro of [{}, { q: 'ana' }, { q: 'e-0001' }, { q: '0001' }, { q: '5540009876' }, { orderId: cuenta.id }])
        expect(await cuentasPorCobrar(v, filtro)).toMatchObject({ total: 1, cuentas: [suya] })
      expect(await pasos(id)).toEqual([['WORK_ORDER_SENT_TO_TERMINAL', { folio: 'E-0001', quoteNumber: 1, amount: 1000 }]])
    })

    it('la encuentra por el nombre escrito en la cuenta, aunque su ficha ya diga otro', async () => {
      const customerId = await ana()
      await manda(await encargo(1000, customerId))
      await prisma.customer.update({ where: { id: customerId }, data: { firstName: 'Ramona' } })
      for (const q of ['ana', 'ramona'])
        expect(await cuentasPorCobrar(v, { q })).toMatchObject({ total: 1, cuentas: [{ nombre: 'E-0001 · Ana' }] })
    })

    it('con un abono manda la misma cuenta, por lo que falta; sin mandarla no sale', async () => {
      const id = await encargo()
      await abono(id, 300)
      expect(await cuentasPorCobrar(v, {})).toEqual({ cuentas: [], total: 0 })
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      expect(await cuentasPorCobrar(v, {})).toMatchObject({ total: 1, cuentas: [{ id: orderId, saldoCents: 70_000 }] })
    })

    it('el nombre: un Adicional lleva su folio; un teléfono escrito como nombre no sale para quien no lo puede ver', async () => {
      const sinNombre = await encargo(500, await ana({ firstName: '5540009876' }))
      await manda(sinNombre)
      const nombres = async (sinContacto: boolean) => (await cuentasPorCobrar(v, { sinContacto })).cuentas.map(c => c.nombre)
      expect(await nombres(false)).toEqual(['E-0001 · 5540009876'])
      expect(await nombres(true)).toEqual(['E-0001'])
      await quita(sinNombre)

      const id = await encargo(1000)
      await regresa(id, await abono(id, 1000), 1000, 200)
      const { money, version } = await ficha(id)
      await todaviaLoDebe(v, id, money!.movements[0].id, { expectedVersion: version }, quien())
      await manda(id)
      expect(await esperando(id)).toEqual(['E-0002-2'])
      expect(await nombres(true)).toEqual(['E-0002-2 · Ana'])
    })

    it('entregado debiendo sale con el mismo nombre, sin mandarlo', async () => {
      const id = await encargo()
      await entregar(v, id, { ...(await con(id)), dueOn: '2099-03-01' }, quien())
      expect((await cuentasPorCobrar(v, {})).cuentas).toMatchObject([{ orderNumber: 'E-0001', nombre: 'E-0001 · Ana' }])
    })

    it('en el panel nadie sale como deudor', async () => {
      await manda(await encargo())
      expect(await deudasEnElPanel()).toEqual([0, 0])
    })

    it('dos personas la mandan a la vez: una sola señal', async () => {
      const id = await encargo()
      const visto = await con(id)
      const quedan = await Promise.allSettled([1, 2].map(() => mandarALaTerminal(v, id, visto, quien())))
      expect(quedan.map(q => q.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(quedan.find(q => q.status === 'rejected')).toMatchObject({ reason: CAMBIO })
      expect(await esperando(id)).toEqual(['E-0001'])
      expect(await pasos(id)).toHaveLength(1)
    })

    it('si ya está esperando no la manda otra vez', async () => {
      const id = await encargo()
      await manda(id)
      expect(await esperando(id)).toEqual(['E-0001'])
      const antes = await fotoQuieta()
      await manda(id)
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
    })

    it('con otra cantidad a la vista, ya pagado, o cambiado por alguien más: 409, no se manda', async () => {
      const id = await encargo()
      const visto = await con(id)
      for (const otra of [0, 999.99, 1000.01])
        await sinEscribir(() => mandarALaTerminal(v, id, { ...visto, expectedRemaining: D(otra) }, quien()), CAMBIO)
      await sinEscribir(() => mandarALaTerminal(v, id, { ...visto, expectedVersion: visto.expectedVersion - 1 }, quien()), CAMBIO)
      await abono(id, 1000)
      await sinEscribir(() => mandarALaTerminal(v, id, visto, quien()), CAMBIO)
    })

    it.each<[caso: string, prepara: () => Promise<string>, error: object]>([
      [
        'ya pagado',
        async () => {
          const id = await encargo()
          await abono(id, 1000)
          return id
        },
        { statusCode: 400, message: 'Este encargo ya no debe nada: no hay nada que cobrar.' },
      ],
      [
        'pagado antes de usar Avoqado',
        () => encargo(1000, undefined, 1000),
        { statusCode: 400, message: 'Este encargo ya no debe nada: no hay nada que cobrar.' },
      ],
      [
        'con su cuenta cubierta y sin cerrar',
        async () => {
          const id = await encargo()
          await manda(id)
          await quita(id)
          await mover((await cuentas(id))[0], 1000, new Date())
          return id
        },
        { statusCode: 400, message: 'Este encargo ya no debe nada: no hay nada que cobrar.' },
      ],
      ['sin aprobar', () => sinAprobar(), { statusCode: 400, message: 'Este encargo todavía no está aprobado: no hay nada que cobrar.' }],
      [
        'entregado debiendo: ya está en la terminal',
        async () => {
          const id = await encargo()
          await entregar(v, id, { ...(await con(id)), dueOn: '2099-03-01' }, quien())
          return id
        },
        { statusCode: 409, code: 'WORK_ORDER_CLOSED' },
      ],
      [
        'cancelado',
        async () => {
          const id = await encargo()
          await cancela(id, 0)
          return id
        },
        { statusCode: 409, code: 'WORK_ORDER_CLOSED' },
      ],
    ])('%s: no hay nada que mandar', async (_caso, prepara, error) => {
      const id = await prepara()
      const { version, money } = await ficha(id)
      const visto = { expectedVersion: version, expectedRemaining: D(money?.remaining ?? 1000) }
      await sinEscribir(() => mandarALaTerminal(v, id, visto, quien()), error)
    })

    it('el negocio apagó Encargos: lo que ya tiene se manda y se quita', async () => {
      const id = await encargo()
      await ajustar(v, { enabled: false })
      await manda(id)
      expect(await esperando(id)).toEqual(['E-0001'])
      await quita(id)
      expect(await esperando(id)).toEqual([])
    })
  })

  describe('la terminal la cobra', () => {
    it('entera: queda pagada, deja de esperar y la ficha lo dice', async () => {
      const id = await encargo()
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await cobraLaTerminal(orderId, 1000)
      expect(await cuentas(id)).toMatchObject([{ paymentStatus: 'PAID', terminalRequestedAt: null }])
      expect((await ficha(id)).money).toMatchObject({ received: 1000, remaining: 0, accounts: [{ state: 'PAID' }] })
      expect(await cuentasPorCobrar(v, { orderId })).toEqual({ cuentas: [], total: 0 })
    })

    it('una parte: sigue esperando por lo que falta', async () => {
      const id = await encargo()
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await cobraLaTerminal(orderId, 400)
      expect(await cuentasPorCobrar(v, {})).toMatchObject({ total: 1, cuentas: [{ id: orderId, saldoCents: 60_000 }] })
    })

    it('rechazada: sigue esperando y nadie sale como deudor', async () => {
      const id = await encargo()
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await cobraLaTerminal(orderId, 1000, 'FAILED')
      expect(await cuentas(id)).toMatchObject([{ paymentStatus: 'PENDING', payLater: false }])
      expect(await cuentasPorCobrar(v, {})).toMatchObject({ total: 1, cuentas: [{ id: orderId, saldoCents: 100_000 }] })
      expect(await deudasEnElPanel()).toEqual([0, 0])
      expect(await falta(id)).toBe(1000)
    })
  })

  describe('esperando', () => {
    const corrige = (id: string, cobro: string, de: number, a: number) =>
      corregirAbono(v, id, cobro, { moneyKey: randomUUID(), seenAmount: D(de), actualAmount: D(a) }, quien())
    /** Con un cambio de precio mandado y sin aprobar. */
    const conCambio = async () => {
      const id = await encargo()
      await guardarBorrador(v, id, { expectedVersion: (await ficha(id)).version, draft: precio(1200) }, quien())
      await mandar(id)
      return id
    }

    /** Cada una prepara el encargo y contesta lo que se intenta mientras espera. */
    it.each<[accion: string, para: string, prepara: () => Promise<[id: string, intenta: () => Promise<unknown>]>]>([
      [
        'abonar',
        'anotar un abono',
        async () => {
          const id = await encargo()
          return [id, () => abono(id, 300)]
        },
      ],
      [
        'corregir un abono de más',
        'corregir un abono',
        async () => {
          const id = await encargo()
          const cobro = await abono(id, 300)
          return [id, () => corrige(id, cobro, 300, 200)]
        },
      ],
      [
        'corregir un abono de menos',
        'corregir un abono',
        async () => {
          const id = await encargo()
          const cobro = await abono(id, 300)
          return [id, () => corrige(id, cobro, 300, 400)]
        },
      ],
      [
        'regresar dinero',
        'regresar dinero',
        async () => {
          const id = await encargo()
          const cobro = await abono(id, 300)
          return [id, () => regresa(id, cobro, 300, 100)]
        },
      ],
      [
        '«Todavía lo debe»',
        'anotar que todavía lo debe',
        async () => {
          const id = await encargo()
          const cobro = await abono(id, 1000)
          await regresa(id, cobro, 1000, 200)
          const primera = (await ficha(id)).money!.movements[0].id
          await regresa(id, cobro, 800, 100)
          const segunda = (await ficha(id)).money!.movements[0].id
          const loDebe = async (refundId: string) => todaviaLoDebe(v, id, refundId, { expectedVersion: (await ficha(id)).version }, quien())
          await loDebe(primera)
          return [id, () => loDebe(segunda)]
        },
      ],
      [
        'entregar',
        'entregar',
        async () => {
          const id = await encargo()
          return [id, async () => entregar(v, id, { ...(await con(id)), dueOn: '2099-03-01' }, quien())]
        },
      ],
      [
        'perdonar',
        'perdonar',
        async () => {
          const id = await encargo()
          const perdon = async () => ({ expectedVersion: (await ficha(id)).version, amount: D(1000), reason: 'x' })
          return [id, async () => perdonar(v, id, await perdon(), quien())]
        },
      ],
      [
        'cancelar',
        'cancelar',
        async () => {
          const id = await encargo()
          return [id, () => cancela(id, 0)]
        },
      ],
      [
        'aprobar el cambio',
        'aprobar el cambio',
        async () => {
          const id = await conCambio()
          const pedido = async () => ({ expectedVersion: (await ficha(id)).version, quoteNumber: 2 })
          return [id, async () => aprobarPorPersonal(v, id, await pedido(), quien())]
        },
      ],
      [
        'cambiar lo recibido antes',
        'cambiar lo recibido antes',
        async () => {
          const id = await encargo()
          const pedido = async () => ({ expectedVersion: (await ficha(id)).version, amount: D(300) })
          return [id, async () => cambiarLoRecibidoAntes(v, id, await pedido(), quien())]
        },
      ],
    ])('%s: 409, y al quitarla se puede', async (_accion, para, prepara) => {
      const [id, intenta] = await prepara()
      await manda(id)
      await sinEscribir(intenta, {
        ...{ statusCode: 409, code: 'WORK_ORDER_AT_TERMINAL' },
        message: `Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para ${para}.`,
      })
      await quita(id)
      await intenta()
    })

    it('el cliente no aprueba el cambio desde su liga, y se le dice por qué', async () => {
      const id = await conCambio()
      const { publicToken } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      const aprueba = () => aprobarPorLiga(publicToken, { quoteNumber: 2, name: 'Ana' }, { ip: '203.0.113.1' })
      await manda(id)
      await sinEscribir(aprueba, {
        ...{ statusCode: 409, code: 'WORK_ORDER_AT_TERMINAL' },
        message: 'Te están cobrando este encargo. Intenta en unos minutos.',
      })
      await quita(id)
      await aprueba()
    })
  })

  describe('quitarla', () => {
    it('no pide versión ni la sube, y repetirla no escribe nada', async () => {
      const id = await encargo()
      const { version } = await manda(id)
      expect(await quita(id)).toEqual(await ficha(id))
      expect((await ficha(id)).version).toBe(version)
      expect(await cuentas(id)).toMatchObject([{ paymentStatus: 'PENDING', payLater: false, terminalRequestedAt: null }])
      expect(await cuentasPorCobrar(v, {})).toEqual({ cuentas: [], total: 0 })
      expect((await pasos(id))[0]).toEqual(['WORK_ORDER_TERMINAL_REMOVED', { folio: 'E-0001', quoteNumber: 1 }])

      const antes = await fotoQuieta()
      expect(await quita(id)).toEqual(await ficha(id))
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
    })

    it('si nunca se mandó, ya se pagó o se canceló, contesta la ficha de ahora', async () => {
      const nuevo = await encargo()
      expect(await quita(nuevo)).toEqual(await ficha(nuevo))
      const id = await encargo()
      await manda(id)
      await cobraLaTerminal((await cuentas(id))[0].id, 1000)
      expect(await quita(id)).toMatchObject({ money: { received: 1000, remaining: 0 } })
      expect(await pasos(id)).toHaveLength(1)
      await cancela(nuevo, 0)
      expect(await quita(nuevo)).toMatchObject({ status: 'CANCELLED' })
    })

    it('un encargo de otra sucursal: 404', async () => {
      const id = await encargo()
      await manda(id)
      const otra = await sucursal()
      await sinEscribir(() => quitarDeLaTerminal(otra, id, quien()), { statusCode: 404 })
    })

    it('con la tarjeta pasando: el cobro se registra como cualquier abono', async () => {
      const id = await encargo()
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await quita(id)
      await cobraLaTerminal(orderId, 1000)
      expect((await ficha(id)).money).toMatchObject({ received: 1000, remaining: 0 })
      expect(await vigilante()).toEqual([])
    })

    it.each<[que: string, hace: (id: string) => Promise<unknown>, deMas: number]>([
      ['abonar una parte', id => abono(id, 300), 300],
      ['abonar todo', id => abono(id, 1000), 1000],
      [
        'bajar el precio',
        async id => {
          await guardarBorrador(v, id, { expectedVersion: (await ficha(id)).version, draft: precio(800) }, quien())
          await mandar(id)
          await aprobarPorPersonal(v, id, { expectedVersion: (await ficha(id)).version, quoteNumber: 2 }, quien())
        },
        200,
      ],
    ])('y %s con la tarjeta pasando: el cobro se registra una vez y el vigilante abre su caso', async (_que, hace, deMas) => {
      const id = await encargo()
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await quita(id)
      await hace(id)
      expect(await vigilante()).toEqual([])

      const llave = randomUUID()
      await cobraLaTerminal(orderId, 1000, 'COMPLETED', llave)
      // Si no le llegó la respuesta, la terminal lo repite.
      await cobraLaTerminal(orderId, 1000, 'COMPLETED', llave)
      expect(await prisma.payment.findMany({ where: { order: { workOrderId: id }, method: 'CREDIT_CARD' } })).toMatchObject([
        { orderId, amount: D(1000), status: 'COMPLETED' },
      ])
      const casos = await vigilante()
      expect(casos).toMatchObject([{ check: 'SOBREPAGO', order_id: orderId, monto: D(deMas) }])
      await abrirCasosDelVigilante(casos)
      expect(await prisma.moneyAnomaly.findMany({ where: { venueId: v } })).toMatchObject([{ category: 'WATCHDOG_OVERPAYMENT' }])
    })

    it('y cancelar con la tarjeta pasando: el cobro se registra y el vigilante abre su caso', async () => {
      const id = await encargo()
      await abono(id, 300)
      await manda(id)
      const [{ id: orderId }] = await cuentas(id)
      await quita(id)
      await cancela(id, 300)
      expect(await vigilante()).toEqual([])

      const [, , tarjeta] = COBROS_DE_60.find(([nombre]) => nombre.includes('terminal'))!
      await tarjeta({ venueId: v, staffId, orderId })
      expect(await ficha(id)).toMatchObject({ status: 'CANCELLED', money: { received: 360 } })
      const casos = await vigilante()
      expect(casos).toMatchObject([{ check: 'SOBREPAGO', order_id: orderId, monto: D(60) }])
      await abrirCasosDelVigilante(casos)
      expect(await prisma.moneyAnomaly.findMany({ where: { venueId: v } })).toMatchObject([{ category: 'WATCHDOG_OVERPAYMENT' }])
    })
  })

  describe('las terminales que sirven', () => {
    const ACTUALIZA = 'Actualiza la app de tu terminal para cobrar encargos.'
    const NO_HAY = 'No hay una terminal que pueda cobrar encargos. Anota el pago con «Anotar abono».'
    const sinCobrar = { config: { settings: { showCheckout: false } } }

    it.each<[caso: string, Parameters<typeof terminal>[0][], { any: boolean; needsUpdate: number }, mensaje: string | null]>([
      ['ninguna', [], { any: false, needsUpdate: 0 }, NO_HAY],
      ['una por actualizar', [{ app: 146 }], { any: false, needsUpdate: 1 }, ACTUALIZA],
      ['una que nunca ha dicho su versión', [{ app: null }], { any: false, needsUpdate: 1 }, ACTUALIZA],
      ['una Nexgo con la versión de las PAX', [{ brand: 'NEXGO', app: 147 }], { any: false, needsUpdate: 1 }, ACTUALIZA],
      ['una Nexgo al día, con su marca como venga', [{ brand: 'Nexgo', app: 900 }], { any: true, needsUpdate: 0 }, null],
      ['una de otra marca', [{ brand: 'INGENICO', app: 9999 }], { any: false, needsUpdate: 1 }, ACTUALIZA],
      ['sin «Cobrar»', [sinCobrar], { any: false, needsUpdate: 0 }, NO_HAY],
      ['con otros ajustes guardados', [{ config: { settings: { showReports: false } } }], { any: true, needsUpdate: 0 }, null],
      [
        'inactiva, retirada, en reparación o sin activar',
        (['INACTIVE', 'RETIRED', 'MAINTENANCE', 'PENDING_ACTIVATION'] as const).map(status => ({ status })),
        { any: false, needsUpdate: 0 },
        NO_HAY,
      ],
      ['sólo la tablet del punto de venta', [{ type: 'POS_ANDROID' }], { any: false, needsUpdate: 0 }, NO_HAY],
      ['una al día y otra por actualizar', [{}, { app: 1 }], { any: true, needsUpdate: 1 }, null],
    ])('%s', async (_caso, hay, sirven, message) => {
      await prisma.terminal.deleteMany({ where: { venueId: v } })
      for (const t of hay) await terminal(t)
      expect(await terminalesQueSirven(v)).toEqual(sirven)
      const id = await encargo()
      if (message) await sinEscribir(() => manda(id), { statusCode: 409, code: 'WORK_ORDER_NO_TERMINAL', message })
      else expect((await manda(id)).id).toBe(id)
    })

    it('cuenta la última versión que dijo, y sólo las de su sucursal', async () => {
      const [{ id }] = await prisma.terminal.findMany({ where: { venueId: v } })
      await diceSuVersion(id, 146)
      expect(await terminalesQueSirven(v)).toEqual({ any: false, needsUpdate: 1 })
      await diceSuVersion(id, 148)
      expect(await terminalesQueSirven(v)).toEqual({ any: true, needsUpdate: 0 })
      expect(await terminalesQueSirven(await sucursal())).toEqual({ any: false, needsUpdate: 0 })
    })

    it('de cada terminal la base lee un solo latido, aunque guarde muchos, y manda el más nuevo', async () => {
      await terminal({ brand: 'NEXGO', app: MINIMAS.NEXGO })
      const terminales = await prisma.terminal.findMany({ where: { venueId: v } })
      const ayer = Date.now() - 24 * 60 * 60 * 1000
      const historial = terminales.flatMap(({ id }) => [...Array(50).keys()].map(i => latido(id, 1, new Date(ayer - i * 300_000))))
      await prisma.terminalHealth.createMany({ data: historial })

      const consulta = jest.spyOn(prisma, '$queryRaw')
      const sirven = await terminalesQueSirven(v)
      const [[partes, ...valores]] = consulta.mock.calls as unknown as [TemplateStringsArray, ...unknown[]][]
      consulta.mockRestore()
      expect(sirven).toEqual({ any: true, needsUpdate: 0 })

      const plan = await prisma.$transaction(async tx => {
        // Con tan pocos datos la base prefiere leer la tabla entera: se le pide el camino que toma con meses de latidos.
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`
        await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`
        await tx.$executeRaw`SET LOCAL enable_sort = off`
        return tx.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON) ${Prisma.sql(partes, ...valores)}`
      })
      expect(latidosLeidos(plan)).toBe(terminales.length)
    })

    it('mientras no salga la app que los cobra, ninguna sirve, y no se lee ninguna versión', async () => {
      minimas.mockRestore()
      await terminal({ app: 999_999 })
      const consulta = jest.spyOn(prisma, '$queryRaw')
      // Actualizarla no serviría de nada: el panel no lo pide.
      expect(await terminalesQueSirven(v)).toEqual({ any: false, needsUpdate: 0 })
      expect(consulta).not.toHaveBeenCalled()
      consulta.mockRestore()
      const id = await encargo()
      await sinEscribir(() => manda(id), { statusCode: 409, code: 'WORK_ORDER_NO_TERMINAL', message: NO_HAY })
    })

    it('se perdió la respuesta y la terminal se apagó: el reintento dice que ya está, no que no hay terminal', async () => {
      const id = await encargo()
      const visto = await con(id)
      await mandarALaTerminal(v, id, visto, quien())
      await prisma.terminal.updateMany({ where: { venueId: v }, data: { status: 'INACTIVE' } })
      await sinEscribir(() => mandarALaTerminal(v, id, visto, quien()), CAMBIO)
      const antes = await fotoQuieta()
      expect(await manda(id)).toMatchObject({ money: { atTerminal: { since: expect.any(String) } } })
      expect(loQueCambio(antes, await fotoQuieta())).toEqual([])
    })
  })
})
