import { randomUUID } from 'crypto'
import { readFileSync, writeFileSync } from 'fs'
import path from 'path'
import { Prisma, type PaymentMethod, type StaffRole } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import * as listaDeLaTerminal from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { abonar, mandarALaTerminal, quitarDeLaTerminal } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import type { Actor } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { entregar, perdonar } from '@/services/workOrders/entregar.service'
import { listarEncargos } from '@/services/workOrders/lista.service'
import { leerEncargoPublico } from '@/services/workOrders/publico.service'
import { diaDe } from '@/services/workOrders/reglas'
import { leerTablero, moverPieza } from '@/services/workOrders/tablero.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { alta, borrador, cuentaDeEncargo, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(180_000)

const ZONA = 'America/Mexico_City'
const D = (n: number) => new Prisma.Decimal(n)
const HOY = () => diaDe(new Date(), ZONA)
const EL_1_DE_MARZO = '2099-03-01'

/** Encargos, bloque 1a-3a, tarea 11: lo que dicen del dinero la ficha, la lista, el tablero y la liga del cliente. */
describe('Encargos: el dinero en las pantallas', () => {
  const { sucursal, persona, cliente, ajustar, mandar, aprobar, limpiar } = escenarioDeEncargos()
  const { WORK_ORDERS_AVAILABLE, WORK_ORDER_PAGE_BASE_URL } = process.env
  let v = ''
  let staffId = ''
  let minimas: jest.SpyInstance
  beforeAll(() => {
    process.env.WORK_ORDERS_AVAILABLE = 'true'
    delete process.env.WORK_ORDER_PAGE_BASE_URL // `ficha.json` trae la dirección de siempre
  })
  beforeEach(async () => {
    minimas = jest.spyOn(listaDeLaTerminal, 'versionConCuentasPorCobrar').mockReturnValue({ PAX: 147 })
    v = await sucursal(ZONA)
    staffId = await persona(v)
  })
  afterEach(async () => {
    minimas.mockRestore()
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: v } })
    await prisma.terminal.deleteMany({ where: { venueId: v } })
    await limpiarNegocioDePrueba(v)
    await prisma.cashDrawerSession.deleteMany({ where: { venueId: v } })
    await prisma.shift.deleteMany({ where: { venueId: v } })
    await prisma.cashRegister.deleteMany({ where: { venueId: v } })
  })
  afterAll(async () => {
    for (const [cual, antes] of Object.entries({ WORK_ORDERS_AVAILABLE, WORK_ORDER_PAGE_BASE_URL }))
      if (antes === undefined) delete process.env[cual]
      else process.env[cual] = antes
    await limpiar()
  })

  /** Con todos los permisos, salvo los que se quiten. */
  const quien = (mas: Partial<Actor> = {}): Actor => ({
    ...{ staffId, verCostos: true, verLiga: true, cobrar: true, devolver: true, fiar: true, sacarEfectivo: true },
    ...mas,
  })
  const precio = (total: number) => ({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
  type Alta = { total?: number; deposito?: number; antes?: number; customerId?: string; mas?: Parameters<typeof borrador>[0] }
  /** Con su cotización mandada, sin aprobar. */
  const cotizado = async ({ total = 1000, deposito = 300, antes: receivedBefore, customerId, mas }: Alta = {}) => {
    const draft = borrador({ ...precio(total), depositAmount: deposito, ...mas })
    const { id } = await crearEncargo(v, alta(customerId ?? (await cliente(v)), { draft, receivedBefore }), quien())
    await mandar(id)
    return id
  }
  /** Aprobado y sin cuenta. */
  const encargo = async (como?: Alta) => {
    const id = await cotizado(como)
    await aprobar(id)
    return id
  }
  const ficha = (id: string, mas?: Partial<Actor>) => fichaDe(v, id, quien(mas))
  const dinero = async (id: string, mas?: Partial<Actor>) => (await ficha(id, mas)).money!
  const falta = async (id: string) => D((await dinero(id)).remaining)
  const conVersion = async (id: string) => ({ expectedVersion: (await ficha(id)).version })
  /** Contesta el id del abono. */
  const abona = async (
    id: string,
    importe: number,
    method: Extract<PaymentMethod, 'CASH' | 'BANK_TRANSFER' | 'CREDIT_CARD'> = 'CASH',
    note?: string,
  ) => {
    const pesos = { amount: D(importe), expectedRemaining: await falta(id) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method, note, ...pesos }, quien())).money!.movements[0].id
  }
  const corrige = (id: string, abono: string, dice: number, fue: number, dueOn?: string) =>
    corregirAbono(v, id, abono, { moneyKey: randomUUID(), seenAmount: D(dice), actualAmount: D(fue), dueOn }, quien())
  const regresa = (id: string, abono: string, visto: number, importe: number, mas: { how?: 'CASH'; dueOn?: string } = {}) => {
    const pesos = { seenRefundable: D(visto), amount: D(importe) }
    return regresarDinero(v, id, abono, { moneyKey: randomUUID(), how: 'SAME', ...pesos, ...mas }, quien())
  }
  const perdona = async (id: string) =>
    perdonar(v, id, { ...(await conVersion(id)), amount: await falta(id), reason: 'De siempre' }, quien())
  const entrega = async (id: string, dueOn?: string) =>
    entregar(v, id, { ...(await conVersion(id)), expectedRemaining: await falta(id), dueOn }, quien())
  const cancela = async (id: string, keep = 0) =>
    cancelar(v, id, { ...(await conVersion(id)), reason: 'Ya no lo quiere', keep: D(keep) }, quien())
  const manda = async (id: string) => mandarALaTerminal(v, id, { ...(await conVersion(id)), expectedRemaining: await falta(id) }, quien())
  const liga = async (id: string) => (await leerEncargoPublico((await prisma.workOrder.findUniqueOrThrow({ where: { id } })).publicToken))!
  /** Una PAX al día: cobra encargos. */
  const terminal = async (appVersionCode = 147) => {
    const { id } = await prisma.terminal.create({
      data: { venueId: v, name: 'Terminal', type: 'TPV_ANDROID', brand: 'PAX', status: 'ACTIVE' },
    })
    await prisma.terminalHealth.create({
      data: {
        ...{
          venueId: v,
          terminalId: id,
          appVersionCode,
          appVersion: '2.0.0',
          blumonEnv: 'SANDBOX',
          uptimeMinutes: 1,
          timestamp: new Date(),
        },
        ...{ healthScore: 100, memoryTotalMB: 1, memoryAvailableMB: 1, memoryUsagePercent: 1, socketConnected: true, online: true },
        ...{ storageTotalMB: 1, storageAvailableMB: 1, storageUsagePercent: 1, manufacturer: 'x', model: 'x', osVersion: 'x' },
      },
    })
  }
  /** La terminal cobra con tarjeta todo lo que falta, con su propina. Contesta el id del cobro. */
  const cobraLaTerminal = async (id: string, propina = 0) => {
    const { accounts, remaining } = await dinero(id)
    const { orderId } = accounts.find(c => c.state === 'OPEN')!
    await recordOrderPayment(
      v,
      orderId,
      {
        ...{ venueId: v, staffId, amount: remaining * 100, tip: propina * 100, status: 'COMPLETED', method: 'CREDIT_CARD', source: 'TPV' },
        ...{ splitType: 'FULLPAYMENT', authorizationNumber: '123456', referenceNumber: randomUUID(), idempotencyKey: randomUUID() },
        ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
      } as unknown as Parameters<typeof recordOrderPayment>[2],
      staffId,
    )
    return (await dinero(id)).movements[0].id
  }

  describe('las cifras de la ficha', () => {
    it('sin cuenta todavía: falta todo, y el anticipo', async () => {
      expect(await dinero(await encargo())).toEqual({
        agreed: 1000,
        receivedBefore: 0,
        received: 0,
        forgiven: 0,
        returned: 0,
        remaining: 1000,
        depositMissing: 300,
        deliveredAt: null,
        dueOn: null,
        terminal: { any: false, needsUpdate: 0 },
        atTerminal: null,
        accounts: [],
        movements: [],
      })
    })

    it('el anticipo baja con lo recibido, también antes de usar Avoqado, y nunca pasa de lo que falta', async () => {
      const id = await encargo({ antes: 100 })
      expect(await dinero(id)).toMatchObject({ receivedBefore: 100, remaining: 900, depositMissing: 200 })
      const abono = await abona(id, 150)
      expect(await dinero(id)).toMatchObject({ received: 150, depositMissing: 50 })
      await abona(id, 400)
      expect(await dinero(id)).toMatchObject({ depositMissing: 0 })
      await regresa(id, abono, 150, 150)
      expect(await dinero(id)).toMatchObject({ received: 400, depositMissing: 0 })

      const casi = await encargo({ deposito: 1000 })
      const cobro = await abona(casi, 1000)
      await regresa(casi, cobro, 1000, 300) // ya pagado: nadie lo debe
      expect(await dinero(casi)).toMatchObject({ received: 700, returned: 300, remaining: 0, depositMissing: 0 })
    })

    it('`receivedBefore` va aparte en la ficha, también en la raíz y sin aprobar; en la liga cuenta en «Recibido»', async () => {
      const id = await cotizado({ antes: 200 })
      const porAprobar = await ficha(id)
      expect(porAprobar).toMatchObject({ status: 'QUOTED', receivedBefore: 200 })
      expect(porAprobar).not.toHaveProperty('money')
      await aprobar(id)
      await abona(id, 300)
      expect(await ficha(id)).toMatchObject({ receivedBefore: 200, money: { receivedBefore: 200, received: 300, remaining: 500 } })
      expect(await liga(id)).toMatchObject({ received: 500, remaining: 500, payments: [{ amount: 300 }] })
      expect(await ficha(await encargo())).not.toHaveProperty('receivedBefore')
    })

    it('acordado $1,000 − recibido $700 − perdonado $300 = falta $0, y lo perdonado no es dinero recibido', async () => {
      const id = await encargo()
      await abona(id, 700)
      await perdona(id)
      expect(await dinero(id)).toMatchObject({
        ...{ agreed: 1000, received: 700, forgiven: 300, returned: 0, remaining: 0, depositMissing: 0 },
        accounts: [{ state: 'PAID', total: 700, remaining: 0, saleOn: HOY() }],
      })
      expect(await liga(id)).toMatchObject({ received: 700, forgiven: 300, remaining: 0 })
    })

    it('«Regresado», vivo, es lo que nadie debe: no lo que volvió a deberse, ni en su cuenta ni en otra', async () => {
      const id = await encargo()
      const abono = await abona(id, 500)
      expect((await regresa(id, abono, 500, 300)).money).toMatchObject({ received: 200, returned: 0, remaining: 800 })
      const resto = await abona(id, 800)
      const { money } = await regresa(id, resto, 800, 100)
      expect(money).toMatchObject({ received: 900, returned: 100, remaining: 0 })
      const [devolucion] = money!.movements
      expect(devolucion).toMatchObject({ kind: 'REFUND', reopened: false, stillOwedAvailable: true })
      const debe = await todaviaLoDebe(v, id, devolucion.id, await conVersion(id), quien())
      expect(debe.money).toMatchObject({ received: 900, returned: 0, remaining: 100 })
      expect(debe.money!.movements[0]).toMatchObject({ id: devolucion.id, reopened: true, stillOwedAvailable: false })
      expect(debe.money!.accounts).toMatchObject([
        { additional: false, state: 'PAID', saleOn: HOY() },
        { folio: 'E-0001-2', additional: true, state: 'OPEN', saleOn: null },
      ])
    })

    it('la propina no es parte de ninguna cifra, y va aparte en su movimiento', async () => {
      await terminal()
      const id = await encargo()
      await abona(id, 300)
      await manda(id)
      const cobro = await cobraLaTerminal(id, 70)
      const { received, movements } = await dinero(id)
      expect(received).toBe(1000)
      expect(movements[0]).toMatchObject({ id: cobro, amount: 700, tip: 70, refundable: 770, manual: false, correctable: false })
      const { money } = await regresa(id, cobro, 770, 750)
      expect(money).toMatchObject({ received: 300, returned: 700 })
      expect(money!.movements[1]).toMatchObject({ id: cobro, refundable: 20 })
      expect(money!.movements[0]).toMatchObject({ of: cobro, amount: 700, tip: 50, refundable: 0, refundWays: [] })
      expect((await liga(id)).payments).toEqual([{ on: HOY(), label: 'Efectivo', amount: 300 }])
    })
  })

  describe('cancelado', () => {
    it('sin un peso: todo en $0, aunque lo acordado siga a la vista', async () => {
      const id = await encargo()
      expect((await cancela(id)).money).toMatchObject({ agreed: 1000, received: 0, returned: 0, remaining: 0, depositMissing: 0 })
      expect(await liga(id)).toMatchObject({ received: 0, remaining: 0, depositMissing: 0, kept: 0, returned: 0 })
    })

    it('de $1,000 con $300 de abono y $100 devueltos: recibido $200, regresado $100, falta $0; y lo que se regresa después también cuenta', async () => {
      const id = await encargo()
      const abono = await abona(id, 300)
      await regresa(id, abono, 300, 100)
      const { money, actions } = await cancela(id, 200)
      expect(money).toMatchObject({
        received: 200,
        returned: 100,
        remaining: 0,
        depositMissing: 0,
        accounts: [{ total: 200, state: 'PAID' }],
      })
      expect(money!.movements[1]).toMatchObject({ id: abono, refundable: 200, refundWays: ['CASH', 'BANK_TRANSFER'], correctable: false })
      expect(actions).toEqual([])
      expect(await liga(id)).toMatchObject({ status: 'CANCELLED', kept: 200, returned: 100, remaining: 0, depositMissing: 0 })

      const despues = await regresa(id, abono, 200, 50)
      expect(despues.money).toMatchObject({ received: 150, returned: 150, remaining: 0 })
      expect(despues.money!.movements[0]).toMatchObject({ stillOwedAvailable: false })
      expect(await liga(id)).toMatchObject({ kept: 150, returned: 150 })
    })

    it('$1,000 corregido a $100: recibido $100, regresado $0, porque una corrección no es dinero que salió', async () => {
      const id = await encargo()
      await corrige(id, await abona(id, 1000), 1000, 100)
      expect((await cancela(id, 100)).money).toMatchObject({ received: 100, returned: 0, remaining: 0 })
      expect(await liga(id)).toMatchObject({ kept: 100, returned: 0 })
    })

    it('un «Todavía lo debe» sí salió: al cancelar cuenta como regresado', async () => {
      const id = await encargo()
      const { money } = await regresa(id, await abona(id, 1000), 1000, 100)
      await todaviaLoDebe(v, id, money!.movements[0].id, await conVersion(id), quien())
      expect((await cancela(id, 900)).money).toMatchObject({ received: 900, returned: 100, remaining: 0 })
      expect(await liga(id)).toMatchObject({ kept: 900, returned: 100 })
    })

    it('con algo recibido antes de usar Avoqado, la liga no dice qué pasó con el dinero: no lo sabemos', async () => {
      const id = await encargo({ antes: 200 })
      await abona(id, 300)
      await cancela(id, 300)
      const suya = await liga(id)
      expect(suya).toMatchObject({ status: 'CANCELLED', remaining: 0 })
      expect(suya).not.toHaveProperty('kept')
      expect(suya).not.toHaveProperty('returned')
    })

    it('entregado o aprobado, la liga no manda `kept`; ni `returned`, si no se le regresó nada', async () => {
      const id = await encargo()
      await abona(id, 1000)
      for (const suya of [await liga(id), (await entrega(id), await liga(id))]) {
        expect(suya).not.toHaveProperty('kept')
        expect(suya).not.toHaveProperty('returned')
      }
    })
  })

  describe('los movimientos', () => {
    const resumidos = async (id: string) =>
      (await dinero(id)).movements.map(({ id: suyo, kind, amount, of, enteredAmount, refundable, correction, reopened, correctable }) => ({
        ...{ id: suyo, kind, amount, of, enteredAmount, refundable, correction, reopened, correctable },
      }))
    const SALIO = { kind: 'REFUND', refundable: 0, correctable: false }

    it('$300 → $500 → $400: las dos correcciones apuntan al primero, que dice $400 y es el único que se corrige', async () => {
      const id = await encargo()
      const abono = await abona(id, 300)
      await corrige(id, abono, 300, 500)
      await corrige(id, abono, 500, 400)
      const CORRECCION = { of: abono, correction: true, correctable: false }
      expect(await resumidos(id)).toEqual([
        // Sale de la corrección de $200, que era lo último que se anotó: el SERVIDOR la escoge así, pero es del mismo abono.
        { ...SALIO, ...CORRECCION, id: expect.any(String), amount: 100, enteredAmount: 100, reopened: true },
        { ...CORRECCION, id: expect.any(String), kind: 'PAYMENT', amount: 200, enteredAmount: 200, refundable: 100, reopened: false },
        {
          ...{ id: abono, kind: 'PAYMENT', amount: 300, enteredAmount: 400, refundable: 300 },
          ...{ of: null, correction: false, reopened: false, correctable: true },
        },
      ])
      expect(await dinero(id)).toMatchObject({ received: 400, returned: 0, remaining: 600 })
    })

    it('una devolución apunta a su abono y le baja lo que queda por regresar, no lo que entró', async () => {
      const id = await encargo()
      const abono = await abona(id, 500)
      await regresa(id, abono, 500, 300)
      expect(await resumidos(id)).toMatchObject([
        { ...SALIO, of: abono, amount: 300, enteredAmount: 300, correction: false, reopened: true },
        { id: abono, of: null, enteredAmount: 500, refundable: 200, correctable: true },
      ])
    })

    it('un abono trae la nota que escribió la cajera; sin nota no trae el campo, y lo que anota el sistema no se enseña', async () => {
      const id = await encargo()
      await abona(id, 100)
      const abono = await abona(id, 300, 'BANK_TRANSFER', 'La mandó su hermana')
      await corrige(id, abono, 300, 500)
      await corrige(id, abono, 500, 400)
      await regresa(id, abono, 300, 50)
      // La base guarda «Corrección de un abono» en la que baja: es el motivo del sistema.
      expect(await prisma.payment.count({ where: { venueId: v, processorData: { path: ['note'], string_contains: 'Corrección' } } })).toBe(
        1,
      )
      const { movements } = await dinero(id)
      expect(movements.map(m => [m.kind, m.correction, m.amount, 'note' in m ? m.note : 'sin el campo'])).toEqual([
        ['REFUND', false, 50, 'sin el campo'],
        ['REFUND', true, 100, 'sin el campo'],
        ['PAYMENT', true, 200, 'sin el campo'],
        ['PAYMENT', false, 300, 'La mandó su hermana'],
        ['PAYMENT', false, 100, 'sin el campo'],
      ])
    })

    it('la corrección de una ya pagada se debe en el Adicional', async () => {
      const id = await encargo()
      await corrige(id, await abona(id, 1000), 1000, 100)
      expect(await resumidos(id)).toMatchObject([
        { ...SALIO, amount: 900, correction: true, reopened: true },
        { enteredAmount: 100, refundable: 100 },
      ])
    })

    it('si lo que queda por regresar es sólo propina, no vuelve a deberse nada: no se pide día de pago', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      await cuentaDeEncargo(fila, { total: 1000, abonos: [{ importe: 400, propina: 40, cuando: new Date() }] })
      const abono = (await dinero(id)).movements[0].id
      await entrega(id, EL_1_DE_MARZO)
      await expect(regresa(id, abono, 440, 400)).rejects.toMatchObject({ code: 'WORK_ORDER_DUE_ON' })
      await regresa(id, abono, 440, 400, { dueOn: EL_1_DE_MARZO })
      const { money } = await regresa(id, abono, 40, 40)
      expect(money!.movements[0]).toMatchObject({ amount: 0, tip: 40, reopened: false, stillOwedAvailable: false })
    })

    it('el efectivo que sale de la caja principal dice de cuál salió', async () => {
      const caja = { venueId: v, openedByStaffId: staffId, openedByName: 'Lupita', startingAmount: D(500) }
      await prisma.cashDrawerSession.create({ data: caja })
      const id = await encargo()
      const { money } = await regresa(id, await abona(id, 500), 500, 100, { how: 'CASH' })
      expect(money!.movements).toMatchObject([
        { kind: 'REFUND', register: 'Caja principal' },
        { kind: 'PAYMENT', register: 'Caja principal' },
      ])
    })

    const DE_LA_TERMINAL = { fundsFlow: 'AVOQADO_PROCESSED', source: 'TPV', processorData: {} } as const
    it.each<[string, PaymentMethod, object, boolean, string[]]>([
      ['en efectivo', 'CASH', {}, true, ['CASH', 'BANK_TRANSFER']],
      ['en efectivo, sin el permiso', 'CASH', {}, false, ['CASH', 'BANK_TRANSFER']],
      ['por transferencia', 'BANK_TRANSFER', {}, true, ['CASH', 'BANK_TRANSFER']],
      ['por transferencia, sin el permiso', 'BANK_TRANSFER', {}, false, ['BANK_TRANSFER']],
      ['con tarjeta de otra terminal', 'CREDIT_CARD', {}, true, ['SAME']],
      ['con tarjeta de otra terminal, sin el permiso', 'CREDIT_CARD', {}, false, ['SAME']],
      ['con la terminal de Avoqado', 'CREDIT_CARD', DE_LA_TERMINAL, true, ['SAME']],
      ['con la terminal de Avoqado, sin el permiso', 'CREDIT_CARD', DE_LA_TERMINAL, false, ['SAME']],
    ])('un abono %s se regresa como lo acepta «Regresar»', async (_caso, metodo, mas, sacarEfectivo, formas) => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      await cuentaDeEncargo(fila, { total: 1000, abonos: [{ importe: 500, cuando: new Date(), metodo, mas }] })
      expect((await dinero(id, { sacarEfectivo })).movements[0].refundWays).toEqual(formas)
      // Siempre viene, aunque no se pueda: la pantalla cuenta cuántas son.
      expect((await dinero(id, { sacarEfectivo, devolver: false })).movements[0].refundWays).toEqual([])
    })

    it('sin el permiso de regresar, o mientras espera en la terminal, no se le hace nada a ninguno', async () => {
      await terminal()
      const id = await encargo()
      const { money } = await regresa(id, await abona(id, 1000), 1000, 100)
      const sePuede = ({ movements }: NonNullable<typeof money>) =>
        movements.map(m => [m.refundWays.length > 0, m.correctable, m.stillOwedAvailable])
      const NADA = [
        [false, false, false],
        [false, false, false],
      ]
      expect(sePuede(money!)).toEqual([
        [false, false, true],
        [true, true, false],
      ])
      expect(sePuede(await dinero(id, { devolver: false }))).toEqual(NADA)
      await todaviaLoDebe(v, id, money!.movements[0].id, await conVersion(id), quien())
      await manda(id)
      const espera = await dinero(id)
      expect(sePuede(espera)).toEqual(NADA)
      expect(espera.movements[1].refundable).toBe(900)
      expect((await ficha(id, { cobrar: false })).actions).toEqual([])
      expect(Date.now() - +new Date(espera.atTerminal!.since)).toBeLessThan(60_000)
    })

    it('ninguno trae el teléfono del cliente', async () => {
      const id = await encargo({ customerId: await cliente(v, { phone: '+525587654321' }) })
      await abona(id, 300)
      expect(JSON.stringify((await ficha(id)).money)).not.toContain('87654321')
    })
  })

  describe('lo que se puede hacer', () => {
    /** Cada encargo, en su estado, y lo que se ofrece a quien tiene todo y a quien sólo cotiza y cobra. */
    const ESTADOS: [nombre: string, llegar: () => Promise<string>, todo: string[], caja: string[]][] = [
      ['por aprobar', () => cotizado(), ['CANCEL', 'RECEIVED_BEFORE'], ['CANCEL']],
      [
        'aprobado, sin un peso',
        () => encargo(),
        ['COLLECT', 'TERMINAL', 'DELIVER_OWING', 'FORGIVE', 'CANCEL', 'RECEIVED_BEFORE'],
        ['COLLECT', 'TERMINAL', 'CANCEL'],
      ],
      [
        'con un abono',
        async () => {
          const id = await encargo()
          await abona(id, 300)
          return id
        },
        ['COLLECT', 'TERMINAL', 'DELIVER_OWING', 'FORGIVE', 'CANCEL_WITH_MONEY'],
        ['COLLECT', 'TERMINAL'],
      ],
      [
        'perdonado entero, sin un peso: lo recibido antes ya no cabe en nada',
        async () => {
          const id = await encargo()
          await perdona(id)
          return id
        },
        ['DELIVER', 'CANCEL'],
        ['DELIVER', 'CANCEL'],
      ],
      [
        'perdonado lo que faltaba de lo recibido antes, que todavía se puede bajar',
        async () => {
          const id = await encargo({ antes: 300 })
          await perdona(id)
          return id
        },
        ['DELIVER', 'CANCEL', 'RECEIVED_BEFORE'],
        ['DELIVER', 'CANCEL'],
      ],
      [
        'pagado',
        async () => {
          const id = await encargo()
          await abona(id, 1000)
          return id
        },
        ['DELIVER', 'CANCEL_WITH_MONEY'],
        ['DELIVER'],
      ],
      [
        'esperando en la terminal',
        async () => {
          const id = await encargo()
          await manda(id)
          return id
        },
        ['TERMINAL_REMOVE'],
        ['TERMINAL_REMOVE'],
      ],
      [
        'entregado debiendo',
        async () => {
          const id = await encargo()
          await entrega(id, EL_1_DE_MARZO)
          return id
        },
        ['COLLECT', 'UNDO_DELIVERY', 'FORGIVE'],
        ['COLLECT', 'UNDO_DELIVERY'],
      ],
      [
        'entregado y pagado',
        async () => {
          const id = await encargo()
          await abona(id, 1000)
          await entrega(id)
          return id
        },
        ['UNDO_DELIVERY'],
        ['UNDO_DELIVERY'],
      ],
      [
        'cancelado',
        async () => {
          const id = await encargo()
          await abona(id, 300)
          await cancela(id, 300)
          return id
        },
        [],
        [],
      ],
    ]
    const PUESTOS: [StaffRole, 'todo' | 'caja'][] = [
      ['CASHIER', 'caja'],
      ['HOST', 'caja'],
      ['MANAGER', 'todo'],
      ['ADMIN', 'todo'],
      ['OWNER', 'todo'],
    ]
    /** Cada puesto, con sus permisos de fábrica, pide la ficha por la app. */
    const porPuesto = async () => {
      const { organizationId } = await prisma.venue.update({ where: { id: v }, data: { status: 'ACTIVE' } })
      const llaves = await Promise.all(
        PUESTOS.map(async ([role]) => {
          const suyo = await persona(v)
          await prisma.staffVenue.updateMany({ where: { staffId: suyo, venueId: v }, data: { role } })
          await prisma.staffOrganization.create({
            data: { staffId: suyo, organizationId, role: 'MEMBER', isPrimary: true, isActive: true },
          })
          return [role, generateAccessToken(suyo, organizationId, v, role)] as const
        }),
      )
      return async (id: string) =>
        Object.fromEntries(
          await Promise.all(
            llaves.map(async ([role, llave]) => {
              const r = await request(app)
                .get(`/api/v1/dashboard/venues/${v}/work-orders/${id}`)
                .set({ Authorization: `Bearer ${llave}` })
              expect(r.status).toBe(200)
              return [role, r.body.actions]
            }),
          ),
        )
    }

    it('por estado y por puesto', async () => {
      await terminal()
      const piden = await porPuesto()
      for (const [nombre, llegar, todo, caja] of ESTADOS) {
        const esperado = Object.fromEntries(PUESTOS.map(([role, cual]) => [role, cual === 'todo' ? todo : caja]))
        expect([nombre, await piden(await llegar())]).toEqual([nombre, esperado])
      }
    })

    it.each<[keyof Actor, string[], string[], string[]]>([
      ['cobrar', ['COLLECT', 'TERMINAL'], ['COLLECT'], []],
      ['verLiga', ['DELIVER_OWING', 'CANCEL'], ['UNDO_DELIVERY'], ['DELIVER', 'CANCEL_WITH_MONEY']],
      ['fiar', ['DELIVER_OWING', 'FORGIVE'], ['FORGIVE'], []],
      ['devolver', ['RECEIVED_BEFORE'], [], ['CANCEL_WITH_MONEY']],
    ])('sin `%s` no sale lo que lo pide', async (permiso, aprobado, entregado, pagado) => {
      await terminal()
      const quita = async (id: string) => {
        const [con, sin] = [(await ficha(id)).actions!, (await ficha(id, { [permiso]: false })).actions!]
        return con.filter(a => !sin.includes(a))
      }
      const id = await encargo()
      expect(await quita(id)).toEqual(aprobado)
      await entrega(id, EL_1_DE_MARZO)
      expect(await quita(id)).toEqual(entregado)
      const otro = await encargo()
      await abona(otro, 1000)
      expect(await quita(otro)).toEqual(pagado)
    })

    it('«Cobrar con la terminal» sólo si alguna sirve, y la ficha dice cuántas faltan por actualizar', async () => {
      const id = await encargo()
      expect(await ficha(id)).toMatchObject({ money: { terminal: { any: false, needsUpdate: 0 } } })
      await terminal(146)
      const vieja = await ficha(id)
      expect(vieja.money!.terminal).toEqual({ any: false, needsUpdate: 1 })
      expect(vieja.actions).not.toContain('TERMINAL')
      await terminal()
      const buena = await ficha(id)
      expect(buena.money!.terminal).toEqual({ any: true, needsUpdate: 1 })
      expect(buena.actions).toContain('TERMINAL')
    })

    it('con un cambio por aprobar no se entrega; cobrar, perdonar y cancelar sí', async () => {
      const id = await encargo()
      await guardarBorrador(v, id, { ...(await conVersion(id)), draft: borrador(precio(1200)) }, quien())
      expect((await ficha(id)).actions).toEqual(['COLLECT', 'FORGIVE', 'CANCEL', 'RECEIVED_BEFORE'])
      const pagado = await encargo()
      await abona(pagado, 1000)
      await guardarBorrador(v, pagado, { ...(await conVersion(pagado)), draft: borrador(precio(1200)) }, quien())
      expect((await ficha(pagado)).actions).toEqual(['CANCEL_WITH_MONEY'])
    })

    it('se mandó a la terminal y se quitó: tiene cuenta, pero nadie cobró, y recepción todavía lo puede cancelar', async () => {
      await terminal()
      const id = await encargo()
      await manda(id)
      await quitarDeLaTerminal(v, id, quien())
      const f = await ficha(id, { devolver: false, fiar: false })
      expect(f.money!.accounts).toMatchObject([{ state: 'OPEN' }])
      expect(f.actions).toEqual(['COLLECT', 'TERMINAL', 'CANCEL'])
    })

    it('si ya se regresó todo lo que entró, cancelarlo sigue pidiendo el permiso de regresar', async () => {
      const id = await encargo()
      await regresa(id, await abona(id, 300), 300, 300)
      expect((await ficha(id)).actions).toContain('CANCEL_WITH_MONEY')
      expect((await ficha(id, { devolver: false })).actions).toEqual(['COLLECT', 'DELIVER_OWING', 'FORGIVE'])
    })
  })

  describe('«Debe · vence el…»', () => {
    it('sólo entregado y mientras falte: pagado o perdonado, el día se queda guardado y ya no sale', async () => {
      const id = await encargo()
      expect(await dinero(id)).toMatchObject({ deliveredAt: null, dueOn: null })
      const debe = (await entrega(id, EL_1_DE_MARZO)).money!
      expect(debe.dueOn).toBe(EL_1_DE_MARZO)
      expect(Date.now() - +new Date(debe.deliveredAt!)).toBeLessThan(60_000)
      expect(debe.depositMissing).toBe(0) // ya se lo llevó: se le cobra el saldo, no un anticipo
      expect(await liga(id)).toMatchObject({ status: 'DELIVERED', remaining: 1000, dueOn: EL_1_DE_MARZO })
      await perdona(id)
      expect(await dinero(id)).toMatchObject({ remaining: 0, dueOn: null })
      expect(await liga(id)).toMatchObject({ dueOn: null })
      expect((await prisma.workOrder.findUniqueOrThrow({ where: { id } })).creditDueOn).not.toBeNull()
    })
  })

  describe('la lista', () => {
    type Filtros = Partial<Parameters<typeof listarEncargos>[1]>
    const lista = (mas: Filtros = {}) => listarEncargos(v, { view: 'owed', page: 1, pageSize: 20, sinContacto: false, ...mas })
    const folios = async (mas: Filtros = {}) => (await lista(mas)).items.map(i => i.folio)

    it('«Por cobrar»: sólo entregados que deben, por vencimiento, con el total exacto aunque se busque o se pagine', async () => {
      const deMarzo = await encargo({ customerId: await cliente(v, { firstName: 'Ana' }) })
      await regresa(deMarzo, await abona(deMarzo, 500), 500, 200)
      await entrega(deMarzo, '2099-02-10')
      await entrega(await encargo({ total: 500.5, customerId: await cliente(v, { firstName: 'Beto' }) }), '2099-03-10')
      const pagado = await encargo()
      await abona(pagado, 1000)
      await entrega(pagado)
      await abona(await encargo(), 100) // debe, pero no se lo han llevado
      const perdonado = await encargo()
      await entrega(perdonado, EL_1_DE_MARZO)
      await perdona(perdonado)

      const todo = await lista()
      expect(todo).toMatchObject({ total: 2, owedTotal: 1200.5, counts: { owed: 2 } })
      expect(todo.items).toMatchObject([
        { folio: 'E-0001', status: 'DELIVERED', remaining: 700, dueOn: '2099-02-10', depositMissing: false },
        { folio: 'E-0002', status: 'DELIVERED', remaining: 500.5, dueOn: '2099-03-10', depositMissing: false },
      ])
      expect(await lista({ q: 'ana' })).toMatchObject({ total: 1, owedTotal: 700, counts: { owed: 2 } })
      expect(await lista({ q: 'nadie' })).toMatchObject({ total: 0, owedTotal: 0, items: [] })
      expect(await lista({ pageSize: 1, page: 2 })).toMatchObject({ total: 2, owedTotal: 1200.5, items: [{ folio: 'E-0002' }] })
      expect(await lista({ page: 9 })).toMatchObject({ total: 2, owedTotal: 1200.5, items: [] })
      expect((await lista({ pageSize: 500 })).pageSize).toBe(100)
      // Lo que suma la base es lo mismo que dice cada renglón.
      expect(todo.items.reduce((suma, i) => suma + i.remaining!, 0)).toBe(todo.owedTotal)
      for (const view of ['active', 'all'] as const) expect(await lista({ view })).not.toHaveProperty('owedTotal')
    })

    it('a igual vencimiento, el folio más nuevo primero', async () => {
      for (let i = 0; i < 3; i++) await entrega(await encargo(), EL_1_DE_MARZO)
      expect(await folios()).toEqual(['E-0003', 'E-0002', 'E-0001'])
    })

    it('un renglón aprobado dice cuánto falta y si falta el anticipo; uno que nunca se aprobó, nada; uno cancelado no debe', async () => {
      await cotizado()
      await encargo()
      await abona(await encargo(), 300)
      await cancela(await encargo())
      await cancela(await cotizado())
      const suyos = Object.fromEntries((await lista({ view: 'all' })).items.map(i => [i.folio, i]))
      for (const sinAprobar of ['E-0001', 'E-0005'])
        for (const campo of ['remaining', 'dueOn', 'depositMissing']) expect(suyos[sinAprobar]).not.toHaveProperty(campo)
      expect(suyos['E-0002']).toMatchObject({ remaining: 1000, dueOn: null, depositMissing: true })
      expect(suyos['E-0003']).toMatchObject({ remaining: 700, dueOn: null, depositMissing: false })
      expect(suyos['E-0004']).toMatchObject({ remaining: 0, dueOn: null, depositMissing: false })
    })

    it('el tablero marca a quien le falta el anticipo', async () => {
      await cotizado()
      await encargo()
      await abona(await encargo(), 300)
      const [porAprobar, etapa] = (await leerTablero(v)).columns
      expect(porAprobar.cards[0]).not.toHaveProperty('depositMissing')
      expect(Object.fromEntries(etapa.cards.map(c => [c.folio, c.depositMissing]))).toEqual({ 'E-0002': true, 'E-0003': false })
    })
  })

  describe('la liga del cliente', () => {
    it('sin nada aprobado no manda el dinero: un anticipo en $0 desaparecería justo cuando hay que pedirlo', async () => {
      const suya = await liga(await cotizado({ antes: 200 }))
      expect(suya).toMatchObject({ agreed: null, quote: { depositAmount: 300 } })
      for (const campo of [
        'depositMissing',
        'remaining',
        'received',
        'receivedBefore',
        'forgiven',
        'payments',
        'dueOn',
        'kept',
        'returned',
      ])
        expect(suya).not.toHaveProperty(campo)
    })

    it('le cierra la suma: acordado = recibido (con lo de antes) + lo que se le regresó y ya no debe + perdonado + falta', async () => {
      const cierra = async (id: string) => {
        const { agreed, received, returned, receivedBefore, forgiven, remaining } = await liga(id)
        expect(received! + (returned ?? 0) + forgiven! + remaining!).toBe(agreed!.total)
        return { received, returned, receivedBefore }
      }
      const id = await encargo({ antes: 200 })
      expect(await cierra(id)).toEqual({ received: 200, returned: undefined, receivedBefore: 200 })
      const abono = await abona(id, 500)
      await regresa(id, abono, 500, 100) // vuelve a deberse: no es lo que se le regresó
      expect(await cierra(id)).toEqual({ received: 600, returned: undefined, receivedBefore: 200 })
      const resto = await abona(id, 400)
      await regresa(id, resto, 400, 300)
      expect(await cierra(id)).toEqual({ received: 700, returned: 300, receivedBefore: 200 })

      const sinAntes = await encargo()
      await regresa(sinAntes, await abona(sinAntes, 1000), 1000, 300)
      expect(await cierra(sinAntes)).toEqual({ received: 700, returned: 300, receivedBefore: undefined })
      await entrega(sinAntes)
      expect(await cierra(sinAntes)).toMatchObject({ returned: 300 })
    })

    it('cancelado con algo de antes: dice lo que se le regresó por aquí, no con cuánto se quedó el negocio', async () => {
      const id = await encargo({ antes: 200 })
      await regresa(id, await abona(id, 300), 300, 100)
      await cancela(id, 200)
      const suya = await liga(id)
      expect(suya).toMatchObject({ status: 'CANCELLED', receivedBefore: 200, returned: 100 })
      expect(suya).not.toHaveProperty('kept')
    })

    it('un renglón por abono, ya corregido y con lo que se le regresó: suman lo recibido; en la ficha salen todos', async () => {
      const id = await encargo({ total: 3000 })
      const deMas = await abona(id, 1000)
      await corrige(id, deMas, 1000, 100)
      await corrige(id, await abona(id, 300, 'BANK_TRANSFER'), 300, 500)
      await regresa(id, await abona(id, 200, 'CREDIT_CARD'), 200, 50)
      const errado = await abona(id, 80)
      await corrige(id, errado, 80, 0)
      const suya = await liga(id)
      expect(suya.payments).toEqual([
        { on: HOY(), label: 'Efectivo', amount: 100 },
        { on: HOY(), label: 'Transferencia', amount: 500 },
        { on: HOY(), label: 'Tarjeta de crédito', amount: 150 },
      ])
      expect(suya).toMatchObject({ received: 750, remaining: 2250, depositMissing: 0 })
      expect((await dinero(id)).movements).toHaveLength(8)
    })

    it('el día de un abono es el de la sucursal', async () => {
      const id = await encargo()
      const fila = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      // Las 11 de la noche del 9 en México; en UTC ya es 10.
      await cuentaDeEncargo(fila, {
        total: 1000,
        abonos: [{ importe: 300, cuando: new Date('2027-01-10T05:00:00Z'), metodo: 'DEBIT_CARD' }],
      })
      expect((await liga(id)).payments).toEqual([{ on: '2027-01-09', label: 'Tarjeta de débito', amount: 300 }])
    })

    it('`ready` cuando todas sus piezas están listas; el estado es el de siempre', async () => {
      const id = await encargo({ deposito: 0, mas: { pieces: [pieza({ title: 'Mesa' }), pieza({ title: 'Silla' })] } })
      const [mesa, silla] = (await ficha(id)).items
      await moverPieza(v, id, mesa.id, 'ready', quien())
      expect(await liga(id)).toMatchObject({ status: 'ACCEPTED', ready: false })
      await moverPieza(v, id, silla.id, 'ready', quien())
      expect(await liga(id)).toMatchObject({ status: 'ACCEPTED', ready: true })
      expect(await liga(await cotizado())).toMatchObject({ status: 'QUOTED', ready: false })
      await cancela(id)
      expect(await liga(id)).toMatchObject({ status: 'CANCELLED', ready: false })
    })

    it.each([
      ['IVA_16', true],
      ['IVA_8', true],
      ['IVA_0', false],
      ['EXENTO', false],
    ] as const)('con %s, «IVA incluido»: %s', async (ivaTratamiento, taxIncluded) => {
      expect(await liga(await cotizado({ mas: { ivaTratamiento } }))).toMatchObject({ taxIncluded })
    })

    it.each(['LIVE_DEMO', 'TRIAL'] as const)('en un negocio de demostración (%s) no dice cómo pagar ni a quién llamar', async status => {
      await ajustar(v, { howToPay: 'Transferencia a la cuenta de siempre', contactPhone: '5512345678' })
      const id = await encargo()
      const real = await liga(id)
      expect(real).toMatchObject({ howToPay: expect.any(String), business: { contactPhone: expect.any(String) } })
      expect(real).not.toHaveProperty('demo')
      await prisma.venue.update({ where: { id: v }, data: { status } })
      expect(await liga(id)).toMatchObject({ demo: true, howToPay: null, business: { contactPhone: null } })
    })

    it('nunca trae costos, teléfono del cliente, quién cobró, su nota, caja, turno ni ids', async () => {
      const desde = new Date(Date.now() - 60 * 60_000)
      const turno = await prisma.shift.create({ data: { venueId: v, staffId, startTime: desde } })
      const extra = await prisma.cashRegister.create({ data: { venueId: v, name: 'Caja de atrás' } })
      await prisma.cashDrawerSession.create({
        data: {
          ...{ venueId: v, cashRegisterId: extra.id, shiftId: turno.id, openedAt: desde, startingAmount: D(500) },
          ...{ openedByStaffId: staffId, openedByName: 'Lupita' },
        },
      })
      const costs = {
        markupPercent: 937.5,
        lines: [{ concept: 'Material caro', quantity: 1, unit: 'g', unitCost: 111.11, extraPercent: 0 }],
      }
      const customerId = await cliente(v, { phone: '+525587654321', email: 'reservada@example.test' })
      const id = await encargo({ customerId, deposito: 0, mas: { pieces: [pieza({ costs })] } })
      const nota = { amount: D(60), expectedRemaining: await falta(id), note: 'Nota privada', method: 'CASH' as const }
      const { money } = await abonar(v, id, { moneyKey: randomUUID(), ...nota }, quien())
      expect(money!.movements[0]).toMatchObject({ register: 'Caja de atrás', by: 'Persona Prueba', note: 'Nota privada' })
      await regresa(id, money!.movements[0].id, 60, 10, { how: 'CASH' })
      const guardado = await prisma.workOrder.findUniqueOrThrow({
        where: { id },
        include: { quotes: { include: { items: { include: { lines: true } } } }, items: true, orders: { include: { payments: true } } },
      })
      const ids = [...new Set(JSON.stringify(guardado).match(/\bc[a-z0-9]{24}\b/g))]
      expect(ids.length).toBeGreaterThan(8)
      const texto = JSON.stringify(await liga(id))
      const privados = ['Material caro', '111.11', '937.5', '87654321', 'reservada', 'Persona', 'Caja de atrás', 'Lupita', 'Nota privada']
      for (const privado of [...ids, ...privados, turno.id, extra.id, guardado.publicToken]) expect(texto).not.toContain(privado)
    })
  })

  /**
   * `tests/__fixtures__/encargos/`: lo que de verdad contestan la ficha y la liga, para las pruebas del DASHBOARD y del checkout. Sólo los
   * ids y el token se cambian por otros fijos. Si cambió a propósito, se vuelven a guardar con `GUARDAR_JSON=1` y prettier.
   */
  it('`ficha.json` y `liga.json` son respuestas reales: si cambian, aquí se ve', async () => {
    const { organizationId } = await prisma.venue.update({ where: { id: v }, data: { status: 'ACTIVE', name: 'Taller de prueba' } })
    await prisma.staff.update({ where: { id: staffId }, data: { firstName: 'María', lastName: 'Prueba' } })
    await prisma.staffOrganization.create({ data: { staffId, organizationId, role: 'MEMBER', isPrimary: true, isActive: true } })
    await ajustar(v, { itemNoun: 'mueble', howToPay: 'En efectivo o por transferencia', contactPhone: '5500000001' })
    const customerId = await cliente(v, { firstName: 'Ana', lastName: 'Prueba', phone: '+525500000002' })
    const mesa = pieza({
      title: 'Mesa',
      lines: [
        { concept: 'Hechura', quantity: 1, unitPrice: 1200 },
        { concept: 'Barniz', quantity: 2, unitPrice: 150 },
      ],
    })
    const entregas = { promisedOn: '2099-12-31', promisedTime: '17:00', validUntil: '2099-12-31' }
    const id = await encargo({ deposito: 1000, antes: 200, customerId, mas: { pieces: [mesa], ...entregas } })
    await corrige(id, await abona(id, 300), 300, 500)
    await regresa(id, await abona(id, 300, 'BANK_TRANSFER', 'La mandó su hermana'), 300, 100)

    // Cuándo pasó cada cosa, fijo.
    const a = (minuto: number) => new Date(Date.UTC(2027, 0, 10, 18, minuto))
    await prisma.workOrder.update({ where: { id }, data: { createdAt: a(0) } })
    await prisma.workOrderQuote.updateMany({ where: { workOrderId: id }, data: { sentAt: a(1), acceptedAt: a(2) } })
    const pagos = await prisma.payment.findMany({ where: { order: { workOrderId: id } }, orderBy: { createdAt: 'asc' }, take: 10 })
    for (const [i, p] of pagos.entries()) await prisma.payment.update({ where: { id: p.id }, data: { createdAt: a(3 + i) } })

    const { publicToken } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
    const llave = generateAccessToken(staffId, organizationId, v, 'MANAGER')
    const respuestas = {
      ficha: await request(app)
        .get(`/api/v1/dashboard/venues/${v}/work-orders/${id}`)
        .set({ Authorization: `Bearer ${llave}` }),
      liga: await request(app).get(`/api/v1/public/work-orders/${publicToken}`),
    }
    for (const [cual, r] of Object.entries(respuestas)) {
      expect([cual, r.status]).toEqual([cual, 200])
      const ids = [...new Set(r.text.match(/\bc[a-z0-9]{24}\b/g))]
      const cambia = (texto: string, suyo: string, fijo: string) => texto.split(suyo).join(fijo)
      const fija = ids.reduce((texto, suyo, i) => cambia(texto, suyo, `id-${i + 1}`), cambia(r.text, publicToken, 'liga-de-prueba'))
      const archivo = path.join(__dirname, `../../__fixtures__/encargos/${cual}.json`)
      if (process.env.GUARDAR_JSON) writeFileSync(archivo, `${JSON.stringify(JSON.parse(fija), null, 2)}\n`)
      expect(JSON.parse(fija)).toEqual(JSON.parse(readFileSync(archivo, 'utf8')))
    }
  })
})
