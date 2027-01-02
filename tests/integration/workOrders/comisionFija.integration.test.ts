import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { createCommissionForPayment, createRefundCommission } from '@/services/dashboard/commission/commission-calculation.service'
import * as comisiones from '@/services/dashboard/commission/commission-calculation.service'
import { reemplazarEsquema } from '@/services/dashboard/commission/reemplazarEsquema'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import type { Actor } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { perdonar } from '@/services/workOrders/entregar.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
import { procesarEfectos } from '../commission/_mundoComisiones'
import { clienteQueCuenta } from '../exchanges/contarConsultas'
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

const D = (n: number) => new Prisma.Decimal(n)
type Persona = 'ana' | 'bea' | 'jefa'
type Esquema = Partial<Prisma.CommissionConfigUncheckedCreateInput>

/** Encargos, bloque 1a-3a, tarea 10: «$50 por venta» es $50 por encargo, no por abono. */
describe('Encargos: la comisión de importe fijo', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let quienes: Record<Persona, string>
  beforeEach(async () => {
    v = await sucursal()
    quienes = { ana: await persona(v), bea: await persona(v), jefa: await persona(v) }
  })
  afterEach(async () => {
    await limpiarNegocioDePrueba(v)
    await prisma.commissionCalculation.deleteMany({ where: { venueId: v } })
  })
  afterAll(limpiar)

  /** «$50 por venta» a quien cobra, para todo el negocio, salvo lo que se cambie. */
  const esquema = (cambios: Esquema = {}) =>
    prisma.commissionConfig.create({
      data: {
        ...{ venueId: v, name: 'Por venta', createdById: quienes.jefa, recipient: 'PROCESSOR', calcType: 'FIXED', defaultRate: 50 },
        ...{ includeTax: true, categoryIds: [], effectiveFrom: new Date('2020-01-01T00:00:00Z') },
        ...cambios,
      },
    })

  const actor = (quien: Persona): Actor => ({
    ...{ staffId: quienes[quien], verCostos: false, verLiga: false },
    ...{ sacarEfectivo: true, devolver: true, fiar: true },
  })
  const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
  const encargo = async (total = 1000, vendedor?: Persona) => {
    const { id } = await crearEncargo(v, alta(await cliente(v), { draft: precio(total) }), actor('jefa'))
    if (vendedor) await prisma.workOrder.update({ where: { id }, data: { sellerStaffId: quienes[vendedor] } })
    await aprobar(id)
    return id
  }
  const ficha = (id: string) => fichaDe(v, id, actor('jefa'))
  const falta = async (id: string) => (await ficha(id)).money!.remaining
  const ultimo = async (id: string) => (await ficha(id)).money!.movements[0].id
  const cuentas = (id: string) => prisma.order.findMany({ where: { workOrderId: id }, orderBy: { orderNumber: 'asc' } })

  /** Anota un abono y contesta su id. */
  const abono = async (id: string, quien: Persona, importe: number) => {
    const pesos = { amount: D(importe), expectedRemaining: D(await falta(id)) }
    return (await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, actor(quien))).money!.movements[0].id
  }
  const terminal = (orderId: string, quien: Persona, importe: number) => {
    const llave = randomUUID()
    return recordOrderPayment(
      v,
      orderId,
      {
        ...{
          venueId: v,
          staffId: quienes[quien],
          amount: importe * 100,
          tip: 0,
          status: 'COMPLETED',
          method: 'CREDIT_CARD',
          source: 'TPV',
        },
        ...{ splitType: 'FULLPAYMENT', authorizationNumber: '123456', referenceNumber: llave, idempotencyKey: llave },
        ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
      } as unknown as Parameters<typeof recordOrderPayment>[2],
      quienes[quien],
    )
  }
  const regresa = async (id: string, cobro: string, visto: number, importe: number) => {
    const p = { moneyKey: randomUUID(), seenRefundable: D(visto), amount: D(importe), how: 'SAME' as const }
    await regresarDinero(v, id, cobro, p, actor('jefa'))
    return ultimo(id)
  }
  const corrige = (id: string, cobro: string, dice: number, fue: number) =>
    corregirAbono(v, id, cobro, { moneyKey: randomUUID(), seenAmount: D(dice), actualAmount: D(fue) }, actor('jefa'))
  const todaviaLaDebe = async (id: string, devolucion: string) =>
    todaviaLoDebe(v, id, devolucion, { expectedVersion: (await ficha(id)).version }, actor('jefa'))
  const perdona = async (id: string) => {
    const { version, money } = await ficha(id)
    return perdonar(v, id, { expectedVersion: version, amount: D(money!.remaining), reason: 'x' }, actor('jefa'))
  }
  const cambiaElPrecio = async (id: string, total: number) => {
    await guardarBorrador(v, id, { expectedVersion: (await ficha(id)).version, draft: precio(total) }, actor('jefa'))
    await aprobar(id)
  }

  const procesar = () => procesarEfectos({ venueId: v } as Parameters<typeof procesarEfectos>[0])
  /** Cada comisión de sus cobros y devoluciones, en la fila o todavía en la cola, de la más vieja a la más nueva. */
  const filas = async (orderIds: string[]) => {
    const pagos = await prisma.payment.findMany({ where: { orderId: { in: orderIds } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    const deEstos = { paymentId: { in: pagos.map(p => p.id) } }
    const guardadas = await prisma.commissionCalculation.findMany({ where: { ...deEstos, status: { not: 'VOIDED' } } })
    const efectos = await prisma.paymentEffect.findMany({ where: { ...deEstos, kind: 'COMMISSION', status: { not: 'DONE' } } })
    const todas = [...guardadas, ...efectos.map(e => e.payload as unknown as (typeof guardadas)[number])]
    return pagos.flatMap(p => todas.filter(c => c.paymentId === p.id))
  }
  /** Cuánto lleva ganado cada quien. Quien no gana nada no sale. */
  const llevan = async (orderIds: string[]): Promise<Partial<Record<Persona, number>>> => {
    const todas = await filas(orderIds)
    const de = (staffId: string) => Number(Prisma.Decimal.sum(0, ...todas.filter(c => c.staffId === staffId).map(c => c.netCommission)))
    return Object.fromEntries(Object.entries(quienes).flatMap(([n, staffId]) => (de(staffId) ? [[n, de(staffId)]] : [])))
  }
  /** Al final: lo mismo en la cola que ya guardado. */
  const ganan = async (orderIds: string[]) => {
    const enLaCola = await llevan(orderIds)
    await procesar()
    expect(await llevan(orderIds)).toEqual(enLaCola)
    return enLaCola
  }
  const suyas = async (id: string) => (await cuentas(id)).map(c => c.id)
  const delEncargo = async (id: string) => ganan(await suyas(id))
  /** A media historia, sin guardar lo que siga en la cola. */
  const hastaAqui = async (id: string) => llevan(await suyas(id))

  describe('si algo falla justo al calcularla', () => {
    /** Antes de calcular la primera, pasa esto. */
    const alCalcular = (pasa: () => Promise<unknown>) => {
      const calcular = comisiones.freezePaymentCommissionInTx
      return jest.spyOn(comisiones, 'freezePaymentCommissionInTx').mockImplementationOnce(async (...a) => {
        await pasa()
        return calcular(...a)
      })
    }
    afterEach(() => jest.restoreAllMocks())
    const porRevisar = async (orderIds: string[]) =>
      prisma.paymentEffect.count({ where: { orderId: { in: orderIds }, dedupeKey: { endsWith: ':policy-error:v1' } } })
    /** Otra persona guarda algo en la ficha de quien cobra: la base ya no deja seguir con lo que este cobro leyó. */
    const guardanSuFicha = () =>
      prisma.staffVenue.updateMany({ where: { venueId: v, staffId: quienes.ana }, data: { posStaffId: randomUUID() } })

    it('choca con otro que guarda a la vez: se repite el abono entero, queda uno solo y su comisión se paga', async () => {
      await esquema()
      const id = await encargo()
      const calcular = alCalcular(guardanSuFicha)
      await abono(id, 'ana', 1000)
      expect(calcular).toHaveBeenCalledTimes(2)
      const suya = await suyas(id)
      expect([await porRevisar(suya), await prisma.payment.count({ where: { orderId: { in: suya } } })]).toEqual([0, 1])
      expect(await delEncargo(id)).toEqual({ ana: 50 })
    })

    it('un pago del panel sin llave no se repite solo: se guarda, y la comisión queda por revisar', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 300)
      const [orderId] = await suyas(id)
      alCalcular(guardanSuFicha)
      await createManualPayment(v, quienes.ana, { orderId, amount: '700', method: 'BANK_TRANSFER', source: 'OTHER' } as never)
      expect([await porRevisar([orderId]), await falta(id)]).toEqual([1, 0])
    })

    it.each([
      ['la ficha de quien cobra está ocupada', 'candado'],
      ['la regla está mal puesta', 'regla'],
    ])('%s: el abono se guarda igual, y la comisión queda por revisar', async (_que, cual) => {
      await esquema()
      const id = await encargo()
      let soltar = () => {}
      let ocupada: Promise<unknown> = Promise.resolve()
      alCalcular(async () => {
        if (cual === 'regla') throw new Error('La regla está mal puesta')
        await new Promise<void>(tomada => {
          ocupada = prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT 1 FROM "StaffVenue" WHERE "venueId" = ${v} AND "staffId" = ${quienes.ana} FOR UPDATE`
            tomada()
            await new Promise<void>(r => (soltar = r))
          })
        })
      })
      await abono(id, 'ana', 1000)
      soltar()
      await ocupada
      expect([await porRevisar(await suyas(id)), await falta(id)]).toEqual([1, 0])
    })
  })

  describe('la gana el cobro que deja pagada la cuenta principal', () => {
    it('tres abonos: nada, nada y $50; y lo vendido de cada uno se sigue contando', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 300)
      await abono(id, 'ana', 300)
      expect(await delEncargo(id)).toEqual({})
      await abono(id, 'ana', 400)
      expect(await delEncargo(id)).toEqual({ ana: 50 })
      expect((await filas(await suyas(id))).map(c => [c.baseAmount, c.grossCommission, c.netCommission].map(Number))).toEqual([
        [300, 0, 0],
        [300, 0, 0],
        [400, 50, 50],
      ])
    })

    it('de un solo pago, $50', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 1000)
      expect(await delEncargo(id)).toEqual({ ana: 50 })
    })

    it('si cobran dos personas, es de quien cobró el último abono', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 900)
      await abono(id, 'bea', 100)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
    })

    it.each([
      ['a quien atendió: el vendedor del encargo', 'SERVER', { ana: 50 }, { vendedor: 'ana' }],
      ['a quien atendió, sin vendedor: quien levantó el encargo', 'SERVER', { jefa: 50 }, {}],
      ['a quien creó la venta: quien levantó el encargo, aunque abra la cuenta y cobre otra persona', 'CREATOR', { jefa: 50 }, {}],
      ['a quien creó la venta, si el encargo no dice quién lo levantó: quien abrió la cuenta', 'CREATOR', { ana: 50 }, { sinAutor: true }],
      ['a quien creó la venta, si tampoco lo dice la cuenta: quien cobró el último', 'CREATOR', { bea: 50 }, { laCuentaNoLoDice: true }],
    ] as [string, 'SERVER' | 'CREATOR', object, { vendedor?: Persona; sinAutor?: boolean; laCuentaNoLoDice?: boolean }][])(
      'según el esquema, %s',
      async (_caso, recipient, ganado, { vendedor, sinAutor, laCuentaNoLoDice }) => {
        await esquema({ recipient })
        const id = await encargo(1000, vendedor)
        if (sinAutor) await prisma.workOrder.update({ where: { id }, data: { createdByStaffId: null } })
        await abono(id, 'ana', 400)
        if (laCuentaNoLoDice) await prisma.order.updateMany({ where: { workOrderId: id }, data: { createdById: null } })
        await abono(id, 'bea', 600)
        expect(await delEncargo(id)).toEqual(ganado)
      },
    )

    it('el último lo cobra la terminal; y uno que llega de más, cuando ya estaba pagada, no da otra', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 300)
      const [{ id: orderId }] = await cuentas(id)
      await terminal(orderId, 'bea', 700)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
      await terminal(orderId, 'ana', 200)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
    })

    it('dos terminales a la vez: una sola', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'jefa', 100)
      const [{ id: orderId }] = await cuentas(id)
      await Promise.all([terminal(orderId, 'ana', 450), terminal(orderId, 'bea', 450)])
      const ganado = await delEncargo(id)
      expect(Object.values(ganado)).toEqual([50])
      expect(ganado.jefa).toBeUndefined()
    })

    it('el mínimo no le paga a un abono, y el máximo topa a la que se gana', async () => {
      await esquema({ minAmount: 80 })
      const conMinimo = await encargo()
      await abono(conMinimo, 'ana', 300)
      await abono(conMinimo, 'ana', 700)
      expect(await delEncargo(conMinimo)).toEqual({ ana: 80 })
      await prisma.commissionConfig.updateMany({ where: { venueId: v }, data: { minAmount: null, maxAmount: 30 } })
      const conMaximo = await encargo()
      await abono(conMaximo, 'bea', 300)
      await abono(conMaximo, 'bea', 700)
      expect(await delEncargo(conMaximo)).toEqual({ bea: 30 })
    })
  })

  describe('nadie la gana', () => {
    it('perdonado: ni sus abonos, ni después quien cobra un Adicional', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      await perdona(id)
      expect(await delEncargo(id)).toEqual({})
      await cambiaElPrecio(id, 1200)
      await abono(id, 'bea', 200)
      expect((await cuentas(id)).map(c => [c.orderNumber, c.paymentStatus])).toEqual([
        ['E-0001', 'PAID'],
        ['E-0001-2', 'PAID'],
      ])
      expect(await delEncargo(id)).toEqual({})
    })

    it('le bajan el precio a lo que ya había dado', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      await cambiaElPrecio(id, 600)
      expect((await cuentas(id)).map(c => c.paymentStatus)).toEqual(['PAID'])
      expect(await delEncargo(id)).toEqual({})
    })

    it('se cancela quedándose con una parte', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      const { version } = await ficha(id)
      await cancelar(v, id, { expectedVersion: version, reason: 'Ya no lo quiere', keep: D(600) }, actor('jefa'))
      expect((await cuentas(id)).map(c => c.paymentStatus)).toEqual(['PAID'])
      expect(await delEncargo(id)).toEqual({})
    })

    it('un Adicional porque subió el precio: la principal ya la dio', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 1000)
      await cambiaElPrecio(id, 1500)
      await abono(id, 'bea', 500)
      expect(await delEncargo(id)).toEqual({ ana: 50 })
    })

    it('con otra regla fija para una categoría, al encargo sólo le aplica la general', async () => {
      await esquema()
      await esquema({ name: 'De una categoría', defaultRate: 70, priority: 9, filterByCategories: true, categoryIds: ['postres'] })
      const id = await encargo()
      await abono(id, 'ana', 600)
      const ultimoAbono = await abono(id, 'ana', 400)
      expect(await delEncargo(id)).toEqual({ ana: 50 })
      await regresa(id, ultimoAbono, 400, 400)
      expect(await delEncargo(id)).toEqual({})
    })

    it('se pagó con un esquema de porcentaje, se devolvió, y el Adicional ya se cobra con uno fijo', async () => {
      const { id: viejo } = await esquema({ calcType: 'PERCENTAGE', defaultRate: 0.1 })
      const id = await encargo()
      const cobro = await abono(id, 'ana', 1000)
      await todaviaLaDebe(id, await regresa(id, cobro, 1000, 1000))
      const fijo = { name: 'El nuevo', calcType: 'FIXED', defaultRate: 50, effectiveFrom: '2026-01-01T00:00:00Z' }
      await reemplazarEsquema(v, viejo, fijo, quienes.jefa)
      await abono(id, 'bea', 1000)
      expect(await delEncargo(id)).toEqual({})
    })

    it('el último lo cobra alguien que no comisiona', async () => {
      const { id: configId } = await esquema()
      const excluida = {
        venueId: v,
        configId,
        staffId: quienes.bea,
        excludeFromCommissions: true,
        customRate: 0,
        createdById: quienes.jefa,
      }
      await prisma.commissionOverride.create({ data: { ...excluida, effectiveFrom: new Date('2020-01-01T00:00:00Z') } })
      const id = await encargo()
      await abono(id, 'ana', 900)
      await abono(id, 'bea', 100)
      expect(await delEncargo(id)).toEqual({})
    })
  })

  // Cada comisión puede estar ya guardada o todavía en la cola cuando llega lo siguiente: el resultado es el mismo.
  describe.each([
    ['guardadas', procesar],
    ['en la cola', async () => undefined],
  ])('devolver y corregir, con las comisiones %s', (_donde, alPaso) => {
    it('devuelto antes de liquidar y vuelto a pagar: una sola', async () => {
      await esquema()
      const id = await encargo()
      const primero = await abono(id, 'ana', 600)
      await alPaso()
      await regresa(id, primero, 600, 600)
      await alPaso()
      await abono(id, 'ana', 400)
      await alPaso()
      await abono(id, 'bea', 600)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
    })

    it('ya pagado, se devuelve el abono que lo liquidó: se va, como en cualquier venta', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      const ultimoAbono = await abono(id, 'ana', 400)
      await alPaso()
      await regresa(id, ultimoAbono, 400, 100)
      expect(await hastaAqui(id)).toEqual({ ana: 37.5 })
      // Nadie lo debe: un Adicional por otra cosa no lo repone.
      await cambiaElPrecio(id, 1500)
      await abono(id, 'bea', 500)
      expect(await hastaAqui(id)).toEqual({ ana: 37.5 })
      await regresa(id, ultimoAbono, 300, 300)
      expect(await delEncargo(id)).toEqual({})
    })

    it('ya pagado, devuelto y vuelto a pagar en un Adicional: una sola, y lo que se había ido es de quien lo cobra', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      const ultimoAbono = await abono(id, 'ana', 400)
      await alPaso()
      const devolucion = await regresa(id, ultimoAbono, 400, 400)
      await alPaso()
      await todaviaLaDebe(id, devolucion)
      await abono(id, 'bea', 150)
      expect(await hastaAqui(id)).toEqual({})
      const alFinal = await abono(id, 'bea', 250)
      await alPaso()
      expect(await hastaAqui(id)).toEqual({ bea: 50 })

      // Y otra vez, ahora sobre el Adicional y sólo una parte.
      const otra = await regresa(id, alFinal, 250, 125)
      await alPaso()
      expect(await hastaAqui(id)).toEqual({ bea: 25 })
      await todaviaLaDebe(id, otra)
      await abono(id, 'ana', 125)
      expect(await delEncargo(id)).toEqual({ ana: 25, bea: 25 })
    })

    it('el dueño cambió el esquema antes de que se volviera a pagar: se repone lo que se había quitado', async () => {
      const { id: viejo } = await esquema()
      const id = await encargo()
      const cobro = await abono(id, 'ana', 1000)
      await alPaso()
      await todaviaLaDebe(id, await regresa(id, cobro, 1000, 1000))
      await alPaso()
      await reemplazarEsquema(v, viejo, { name: 'El nuevo', defaultRate: 60, effectiveFrom: '2026-01-01T00:00:00Z' }, quienes.jefa)
      await abono(id, 'bea', 1000)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
    })

    it('ya pagado, se devuelve un abono que no la ganó: no quita nada, y volver a pagarlo tampoco da otra', async () => {
      await esquema()
      const id = await encargo()
      const primero = await abono(id, 'ana', 600)
      await abono(id, 'ana', 400)
      await alPaso()
      const devolucion = await regresa(id, primero, 600, 600)
      await alPaso()
      expect(await hastaAqui(id)).toEqual({ ana: 50 })
      await todaviaLaDebe(id, devolucion)
      await abono(id, 'bea', 600)
      expect(await delEncargo(id)).toEqual({ ana: 50 })
    })

    it('ya pagado, el último abono se anotó de más: se queda completa con quien liquidó, y el Adicional no da otra', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      const ultimoAbono = await abono(id, 'ana', 400)
      await alPaso()
      await corrige(id, ultimoAbono, 400, 100)
      await alPaso()
      expect(await hastaAqui(id)).toEqual({ ana: 50 })
      await abono(id, 'bea', 300)
      expect(await hastaAqui(id)).toEqual({ ana: 50 })
      // De los $100 que sí entraron se le regresa la mitad: la mitad de la comisión.
      await regresa(id, ultimoAbono, 100, 50)
      expect(await delEncargo(id)).toEqual({ ana: 25 })
    })

    it('ya pagado, se regresó una parte y luego se corrige: corregir no quita más', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'ana', 600)
      const ultimoAbono = await abono(id, 'ana', 400)
      await alPaso()
      await regresa(id, ultimoAbono, 400, 40)
      await alPaso()
      expect(await hastaAqui(id)).toEqual({ ana: 45 })
      await corrige(id, ultimoAbono, 400, 100)
      expect(await hastaAqui(id)).toEqual({ ana: 45 })
      await abono(id, 'bea', 300)
      expect(await delEncargo(id)).toEqual({ ana: 45 })
    })

    it('el primero se anotó de más y se corrige antes de liquidar: una sola, al liquidar', async () => {
      await esquema()
      const id = await encargo(2000)
      const primero = await abono(id, 'ana', 1000)
      await alPaso()
      await corrige(id, primero, 1000, 100)
      expect(await hastaAqui(id)).toEqual({})
      await abono(id, 'bea', 1900)
      expect(await delEncargo(id)).toEqual({ bea: 50 })
    })
  })

  describe('un abono anotado de menos', () => {
    it('la comisión de lo que faltó es de quien cobró el original, no de quien corrige', async () => {
      await esquema()
      const id = await encargo()
      await abono(id, 'bea', 600)
      const suyo = await abono(id, 'ana', 100)
      await corrige(id, suyo, 100, 400)
      expect((await cuentas(id)).map(c => c.paymentStatus)).toEqual(['PAID'])
      expect(await delEncargo(id)).toEqual({ ana: 50 })
    })

    it('también en la de porcentaje', async () => {
      await esquema({ calcType: 'PERCENTAGE', defaultRate: 0.1 })
      const id = await encargo()
      const suyo = await abono(id, 'ana', 100)
      await corrige(id, suyo, 100, 400)
      expect(await delEncargo(id)).toEqual({ ana: 40 })
    })
  })

  describe('lo que no cambia', () => {
    it('la de porcentaje a quien creó la venta: todo es de quien levantó el encargo, también el Adicional que abrió otra persona', async () => {
      await esquema({ recipient: 'CREATOR', calcType: 'PERCENTAGE', defaultRate: 0.1 })
      const id = await encargo()
      await abono(id, 'ana', 400)
      await abono(id, 'bea', 600)
      expect(await delEncargo(id)).toEqual({ jefa: 100 })
      await cambiaElPrecio(id, 1500)
      await abono(id, 'bea', 500)
      expect(await cuentas(id)).toHaveLength(2)
      expect(await delEncargo(id)).toEqual({ jefa: 150 })
    })

    it('la de porcentaje va con cada abono, también al devolver y al corregir', async () => {
      await esquema({ calcType: 'PERCENTAGE', defaultRate: 0.1, minAmount: 35 })
      const id = await encargo()
      await abono(id, 'ana', 300)
      const segundo = await abono(id, 'bea', 700)
      expect(await delEncargo(id)).toEqual({ ana: 35, bea: 70 })
      await corrige(id, segundo, 700, 350)
      expect(await delEncargo(id)).toEqual({ ana: 35, bea: 35 })
      await abono(id, 'ana', 350)
      expect(await delEncargo(id)).toEqual({ ana: 70, bea: 35 })
    })

    const venta = async () =>
      (
        await prisma.order.create({
          data: {
            ...{ venueId: v, orderNumber: randomUUID(), contratoDePrecio: 'IVA_INCLUIDO', taxAmount: 0 },
            ...{ subtotal: 900, total: 900, remainingBalance: 900 },
            items: { create: { productName: 'Venta', quantity: 1, unitPrice: 900, total: 900, taxAmount: 0 } },
          },
        })
      ).id
    const cobra = (orderId: string, quien: Persona, importe: number, propina = 0) => {
      const pesos = { amount: String(importe), tipAmount: String(propina) }
      const cobro = { orderId, ...pesos, method: 'BANK_TRANSFER', source: 'OTHER', idempotencyKey: randomUUID() }
      return createManualPayment(v, quienes[quien], cobro as Parameters<typeof createManualPayment>[2])
    }
    const devuelve = (paymentId: string, importe: number, propina = 0) => {
      const centavos = { amount: (importe + propina) * 100, tipRefundCents: propina * 100 }
      const reembolso = { venueId: v, paymentId, ...centavos, reason: 'OTHER', staffId: quienes.jefa, refundMethod: 'BANK_TRANSFER' }
      return issueRefund(reembolso as Parameters<typeof issueRefund>[0])
    }

    it('una venta normal: $50 por cada cobro, en uno o en tres, con su mínimo; y se va con el que se devuelve', async () => {
      await esquema({ minAmount: 60 })
      const entera = await venta()
      await cobra(entera, 'ana', 900)
      expect(await ganan([entera])).toEqual({ ana: 60 })

      const enTres = await venta()
      await cobra(enTres, 'ana', 300)
      const segundo = await cobra(enTres, 'ana', 300)
      await terminal(enTres, 'bea', 300)
      expect(await ganan([enTres])).toEqual({ ana: 120, bea: 60 })
      await devuelve(segundo.id, 150)
      expect(await ganan([enTres])).toEqual({ ana: 90, bea: 60 })
    })

    it('una venta normal con propina, que se reabre al devolver un pago y se vuelve a cobrar', async () => {
      await esquema({ includeTips: true })
      const cuenta = await venta()
      const primero = await cobra(cuenta, 'ana', 300, 30)
      await devuelve(primero.id, 150, 15)
      expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: cuenta } })).remainingBalance)).toBe(750)
      await cobra(cuenta, 'bea', 750, 20)
      expect(await ganan([cuenta])).toEqual({ ana: 25, bea: 50 })
      expect((await filas([cuenta])).map(c => [c.baseAmount, c.tipAmount, c.grossCommission, c.netCommission].map(Number))).toEqual([
        [330, 30, 50, 50],
        [-165, -15, -25, -25],
        [770, 20, 50, 50],
      ])
    })

    it('una venta normal no hace ni una consulta de más, ni al cobrar ni al devolver', async () => {
      const contador = clienteQueCuenta()
      const cuesta = async (calcula: (o: Parameters<typeof createCommissionForPayment>[1]) => Promise<unknown[]>) => {
        await contador.reiniciar()
        expect(await contador.db.$transaction(tx => calcula({ db: tx, sink: async () => ({ id: 'x' }) as never }))).toHaveLength(1)
        return contador.consultas()
      }
      const mide = async (cambios: Esquema) => {
        const { id } = await esquema(cambios)
        const pago = await cobra(await venta(), 'ana', 900)
        const cobrar = await cuesta(o => createCommissionForPayment(pago.id, o))
        const { refundId: refundPaymentId } = await devuelve(pago.id, 450)
        await prisma.paymentEffect.deleteMany({ where: { paymentId: refundPaymentId, kind: 'COMMISSION' } })
        const devolver = await cuesta(o => createRefundCommission(refundPaymentId, pago.id, o))
        // Un cobro viejo puede traer ahí cualquier cosa.
        await prisma.payment.update({ where: { id: pago.id }, data: { processorData: { refunds: 'x' } } })
        const deUnoViejo = await cuesta(o => createRefundCommission(refundPaymentId, pago.id, o))
        await prisma.commissionConfig.update({ where: { id }, data: { active: false } })
        return { cobrar, devolver, deUnoViejo }
      }
      // Lo que costaba antes de Encargos, medido en 53d4c742f3.
      const deSiempre = { cobrar: 18, devolver: 12, deUnoViejo: 12 }
      expect(await mide({ calcType: 'PERCENTAGE', defaultRate: 0.1 })).toEqual(deSiempre)
      expect(await mide({})).toEqual(deSiempre)
      await contador.cerrar()
    })
  })
})
