import { Prisma, type Order, type WorkOrder } from '@prisma/client'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { mezclaDeLaOrden } from '@/services/fiscal/mezclaDeOrden'
import * as inventoryPosting from '@/services/inventory/inventoryPosting.service'
import { captureReferral } from '@/services/referrals/referralCapture.service'
import { activateReferralProgram } from '@/services/referrals/referralProgram.service'
import { computeOrderBalance } from '@/services/shared/orderBalance'
import { findPaidButOpenOrders } from '@/services/shared/pagadaPeroAbierta'
import { settleStandalonePaymentInTx } from '@/services/tpv/payment.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { cerrarSinCobroEnTx, dejarEnCeroEnTx, reescribirCuentaEnTx, trasCerrarSinCobro } from '@/services/workOrders/contenido'
import { abrirAdicionalEnTx, abrirCuentaEnTx, esAdicional, type RenglonDeCuenta } from '@/services/workOrders/cuenta'
import { folioDeEncargo } from '@/services/workOrders/reglas'
import type { BorradorInput, RenglonInput } from '@/services/workOrders/tipos'
import { diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { DESDE_ENCARGOS, alta, borrador, cuentaDeEncargo, escenarioDeEncargos, mover, pieza } from '../../__helpers__/encargos'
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
/** Al mediodía: de madrugada el día de negocio y el del calendario no son el mismo, y cada reporte usa el suyo. */
const HACE_UN_MES = new Date(
  +inicioDelDiaDeNegocio(diaDeNegocioDe(new Date(Date.now() - 30 * 24 * 60 * 60_000), ZONA), ZONA) + 8 * 60 * 60_000,
)

/** Encargos, bloque 1a-3: el único código que le cambia el contenido a una cuenta, y que la cierra sin un cobro nuevo. */
describe('Encargos: el contenido de la cuenta', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  let staffId = ''

  beforeAll(async () => {
    v = await sucursal(ZONA)
    // Los puntos y los referidos piden un plan de pago.
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
    staffId = await persona(v)
  })
  afterAll(async () => {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: v || 'ninguna' } })
    await prisma.referral.deleteMany({ where: { venueId: v || 'ninguna' } })
    await limpiarNegocioDePrueba(v)
    await limpiar()
  })

  /** Aprobado. */
  const encargo = async (
    lines: RenglonInput[] = [{ concept: 'Hechura', quantity: 1, unitPrice: 1000 }],
    mas: Partial<BorradorInput> = {},
  ) => {
    const draft = borrador({ pieces: [pieza({ title: 'Anillo', lines })], ...mas })
    const { id } = await crearEncargo(v, alta(await cliente(v), { draft }), { staffId, verCostos: false, verLiga: false })
    await aprobar(id)
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  /** De $1,000, con `n` abonos de $100 hace un mes. */
  const conAbonos = async (n: number, mas: Partial<BorradorInput> = {}) => {
    const e = await encargo(undefined, mas)
    return { e, cuenta: await cuentaDeEncargo(e, { total: 1000, abonos: Array(n).fill({ importe: 100, cuando: HACE_UN_MES }) }) }
  }
  const con = <T>(e: WorkOrder, fn: (tx: TxConReintento, e: WorkOrder, cuenta: Order | null) => Promise<T>) =>
    conEncargo(v, e.id, { conCuenta: true, cerrado: 'dejar' }, fn)
  const enTx = <T>(fn: (tx: TxConReintento) => Promise<T>) => withDeadlockRetry(fn, { etiqueta: 'prueba' })
  const renglon = (total: number, cambios: Partial<RenglonDeCuenta> = {}): RenglonDeCuenta => ({
    productName: 'Anillo · Hechura',
    quantity: 1,
    unitPrice: new Prisma.Decimal(total),
    total: new Prisma.Decimal(total),
    ivaTratamiento: 'IVA_16',
    satProductKey: null,
    satUnitKey: null,
    ...cambios,
  })
  const completa = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        items: { orderBy: { sequence: 'asc' } },
        orderDiscounts: true,
        payments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    })
  /** El mismo de abonar: un centavo no se puede cobrar, porque para quien cobra la cuenta ya está saldada. */
  const unCentavo = (e: WorkOrder) => ({
    statusCode: 400,
    code: 'WORK_ORDER_AMOUNT',
    message: `Con eso faltaría $0.01. Cambia el importe de ${folioDeEncargo(e.number)}.`,
  })
  const importes = (o: Order) => [o.subtotal, o.discountAmount, o.total, o.paidAmount, o.remainingBalance, o.tipAmount].map(Number)
  const vales = (orderId: string) => prisma.inventoryPosting.count({ where: { venueId: v, sourceId: orderId } })
  const encendida = async (tx: Prisma.TransactionClient) => {
    const [{ valor }] = await tx.$queryRaw<{ valor: string | null }[]>`SELECT current_setting('avoqado.encargo', true) AS valor`
    return valor === 'on'
  }
  /** Perdona lo que falta y la cierra, como «Perdonar el saldo», sin lo de después del commit. */
  const cerrarPerdonada = (e: WorkOrder, conEfectos = true) =>
    con(e, async (tx, _, abierta) => {
      if (!abierta) return null
      const { items, remainingBalance: monto } = await tx.order.findUniqueOrThrow({ where: { id: abierta.id }, include: { items: true } })
      const renglones = items.map(i => renglon(+i.total, { productName: i.productName!, ivaTratamiento: e.ivaTratamiento as 'IVA_16' }))
      const { cuenta, falta } = await reescribirCuentaEnTx(tx, abierta, { renglones, descuento: { nombre: 'Saldo perdonado', monto } })
      expect(+falta).toBe(0)
      return cerrarSinCobroEnTx(tx, cuenta, { staffId, conEfectos })
    })
  const perdonar = async (e: WorkOrder, conEfectos = true) => {
    const cierre = await cerrarPerdonada(e, conEfectos)
    if (cierre) await trasCerrarSinCobro(v, cierre)
    return cierre
  }

  describe('reescribir', () => {
    it('renglones y totales con dos abonos puestos: los importes son los de `computeOrderBalance`', async () => {
      const e = await encargo()
      const abonos = [
        { importe: 300, propina: 50, cuando: HACE_UN_MES },
        { importe: 200, cuando: HACE_UN_MES },
      ]
      const cuenta = await cuentaDeEncargo(e, { total: 1000, abonos })
      // Uno que nunca se completó no es dinero recibido.
      await mover(cuenta, 400, HACE_UN_MES, { status: 'FAILED' })
      const antes = await completa(cuenta.id)

      const nuevos = [
        renglon(900, { quantity: 2, unitPrice: new Prisma.Decimal(450), satProductKey: '54101600', satUnitKey: 'H87' }),
        renglon(300.5, { productName: 'Anillo · Piedra' }),
      ]
      const r = await con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, { renglones: nuevos }))

      const { items, orderDiscounts, payments, ...despues } = await completa(cuenta.id)
      expect(r.cuenta).toEqual(despues)
      expect(+r.falta).toBe(700.5)
      expect(importes(despues)).toEqual([1200.5, 0, 1250.5, 550, 700.5, 50])
      const saldo = computeOrderBalance(
        despues,
        payments.filter(p => p.status === 'COMPLETED'),
      )
      for (const campo of ['total', 'paidAmount', 'remainingBalance', 'tipAmount'] as const)
        expect({ campo, importe: +despues[campo] }).toEqual({ campo, importe: +saldo[campo] })
      expect(items.map(i => [i.sequence, i.productName, i.quantity, +i.unitPrice, +i.total, i.satProductKey, i.satUnitKey])).toEqual([
        [0, 'Anillo · Hechura', 2, 450, 900, '54101600', 'H87'],
        [1, 'Anillo · Piedra', 1, 300.5, 300.5, null, null],
      ])
      for (const i of items) expect(i).toMatchObject({ categoryName: 'Encargos', ivaTratamiento: 'IVA_16', productId: null })
      for (const i of items) expect(+i.taxAmount).toBe(0)
      expect(orderDiscounts).toEqual([])

      // Ni sus cobros, ni su fecha, ni cómo va: sólo el contenido. Quien la tenía abierta en otra pantalla se entera.
      expect(payments).toEqual(antes.payments)
      const cambian = ['subtotal', 'total', 'remainingBalance', 'version', 'updatedAt']
      const lodemas = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => !cambian.includes(k)))
      expect(lodemas({ ...despues, items: 0, orderDiscounts: 0, payments: 0 })).toEqual(
        lodemas({ ...antes, items: 0, orderDiscounts: 0, payments: 0 }),
      )
      expect(despues.version).toBe(antes.version + 1)
    })

    it('con un abono que se devolvió: lo devuelto vuelve a deberse también en la nueva', async () => {
      const e = await encargo()
      const abonos = [300, -100].map(importe => ({ importe, cuando: HACE_UN_MES }))
      await cuentaDeEncargo(e, { total: 1000, abonos })
      const { cuenta } = await con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, { renglones: [renglon(1500)] }))
      expect(importes(cuenta)).toEqual([1500, 0, 1500, 200, 1300, 0])
    })

    it.each([
      ['IVA_16', 0.16],
      ['IVA_8', 0.08],
      ['IVA_0', 0],
      ['EXENTO', 0],
    ] as const)(
      'el descuento con %s es una fila de la venta, con su parte en cada renglón; reescribir otra vez no lo repite',
      async (ivaTratamiento, tasa) => {
        const { e, cuenta } = await conAbonos(2, { ivaTratamiento })
        const contenido = {
          renglones: [renglon(600, { ivaTratamiento }), renglon(400, { ivaTratamiento })],
          descuento: { nombre: 'Saldo perdonado', monto: new Prisma.Decimal(800) },
        }
        for (let i = 0; i < 2; i++) await con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, contenido))

        const { items, orderDiscounts, ...despues } = await completa(cuenta.id)
        expect(importes(despues)).toEqual([1000, 800, 200, 200, 0, 0])
        expect(orderDiscounts).toMatchObject([{ name: 'Saldo perdonado', type: 'FIXED_AMOUNT', discountId: null, couponCodeId: null }])
        expect(+orderDiscounts[0].amount).toBe(800)
        expect(JSON.stringify(orderDiscounts[0].reparto)).toContain(items[1].id)
        // En la cabecera y en su fila, nunca además en el renglón: así nadie lo resta dos veces. Para la factura y el IVA son $200.
        expect(items.map(i => [+i.total, +i.discountAmount])).toEqual([
          [600, 0],
          [400, 0],
        ])
        const { mezcla, aproximada } = mezclaDeLaOrden(items as never, { ...despues, orderDiscounts } as never)
        expect({ mezcla, aproximada }).toEqual({
          mezcla: [{ tratamiento: ivaTratamiento, tasa, grossCents: 20000 }],
          aproximada: false,
        })
      },
    )

    it('por qué se perdonó y quién lo hizo salen en «Descuentos aplicados»', async () => {
      const { e, cuenta } = await conAbonos(2)
      const { id: appliedById } = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: v, staffId } })
      const descuento = { nombre: 'Saldo perdonado', monto: new Prisma.Decimal(800), reason: 'Se entregó tarde', appliedById }
      await con(e, async (tx, _, abierta) => {
        const r = await reescribirCuentaEnTx(tx, abierta!, { renglones: [renglon(1000)], descuento })
        return cerrarSinCobroEnTx(tx, r.cuenta, { staffId, conEfectos: false })
      })
      const { rows } = await listarDescuentosAplicados(v, { reason: 'Se entregó tarde' })
      expect(rows).toMatchObject([
        { orderId: cuenta.id, name: 'Saldo perdonado', amount: 800, reason: 'Se entregó tarde', appliedBy: 'Persona Prueba' },
      ])
    })

    it.each([5, 0])('con %i abonos de $100, nunca deja $0.01 por cobrar: 400 y nada cambia; $0.02 sí', async n => {
      const { e, cuenta } = await conAbonos(n)
      const antes = await completa(cuenta.id)
      const reescribir = (total: number, perdonado = 0) =>
        con(e, (tx, _, abierta) =>
          reescribirCuentaEnTx(tx, abierta!, {
            renglones: [renglon(total)],
            descuento: perdonado ? { nombre: 'Saldo perdonado', monto: new Prisma.Decimal(perdonado) } : undefined,
          }),
        )
      const recibido = n * 100
      await expect(reescribir(recibido + 0.01)).rejects.toMatchObject(unCentavo(e))
      await expect(reescribir(recibido + 300.01, 300)).rejects.toMatchObject(unCentavo(e))
      expect(await completa(cuenta.id)).toEqual(antes)
      expect(+(await reescribir(recibido + 0.02)).falta).toBe(0.02)
      expect(+(await reescribir(recibido)).falta).toBe(0)
    })

    it('por menos de lo ya recibido: 409 y nada cambia. Primero se devuelve', async () => {
      const { e, cuenta } = await conAbonos(3)
      const antes = await completa(cuenta.id)
      await expect(con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, { renglones: [renglon(299.99)] }))).rejects.toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_PRICE_BELOW_PAID',
        message: `Ya recibiste $300.00 de ${folioDeEncargo(e.number)}. Devuelve $0.01 antes de bajar el precio.`,
      })
      expect(await completa(cuenta.id)).toEqual(antes)
    })

    it.each(['PAID', 'REFUNDED'] as const)('una %s contesta 409 y no cambia nada', async paymentStatus => {
      const e = await encargo()
      const { id } = await cuentaDeEncargo(e, { total: 1000, abonos: [{ importe: 1000, cuando: HACE_UN_MES }], pagadaEn: HACE_UN_MES })
      const cuenta = await prisma.order.update({ where: { id }, data: { paymentStatus } })
      const antes = await completa(id)
      const error = {
        statusCode: 409,
        code: 'WORK_ORDER_CHANGED',
        message: `La cuenta ${folioDeEncargo(e.number)} ya está cerrada: no se le cambia nada.`,
      }
      await expect(enTx(tx => reescribirCuentaEnTx(tx, cuenta, { renglones: [renglon(1200)] }))).rejects.toMatchObject(error)
      await expect(enTx(tx => dejarEnCeroEnTx(tx, e, cuenta, 'Encargo cancelado'))).rejects.toMatchObject(error)
      // Ni con la foto de cuando seguía abierta.
      const vieja = { ...cuenta, paymentStatus: 'PARTIAL' as const }
      await expect(enTx(tx => reescribirCuentaEnTx(tx, vieja, { renglones: [renglon(1200)] }))).rejects.toMatchObject(error)
      expect(await completa(id)).toEqual(antes)
    })

    it('la cuenta de una venta que no es de un encargo no se toca', async () => {
      const datos = { contratoDePrecio: 'IVA_INCLUIDO', subtotal: 100, taxAmount: 0, total: 100, remainingBalance: 100 } as const
      const create = { productName: 'Producto', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 }
      const venta = await prisma.order.create({ data: { venueId: v, orderNumber: 'MOSTRADOR-1', ...datos, items: { create } } })
      const antes = await completa(venta.id)
      await expect(enTx(tx => reescribirCuentaEnTx(tx, venta, { renglones: [renglon(50)] }))).rejects.toThrow()
      expect(await completa(venta.id)).toEqual(antes)
    })
  })

  describe('el permiso de la base queda apagado al terminar', () => {
    it('después de escribir, y la base vuelve a negar el cambio en esa misma transacción', async () => {
      const { e } = await conAbonos(1)
      await expect(
        con(e, async (tx, _, abierta) => {
          await reescribirCuentaEnTx(tx, abierta!, { renglones: [renglon(1200)] })
          expect(await encendida(tx)).toBe(false)
          await tx.order.update({ where: { id: abierta!.id }, data: { subtotal: 1 } })
        }),
      ).rejects.toMatchObject({ code: 'WORK_ORDER_ACCOUNT' })
    })

    /** Devuelve qué dijo el error. */
    const falla = (tx: TxConReintento, cuenta: Order | null, cambios: Partial<RenglonDeCuenta>) =>
      reescribirCuentaEnTx(tx, cuenta!, { renglones: [renglon(1000, cambios)] }).then(
        () => 'no falló',
        (x: Error) => x.message,
      )

    it('si la base rechaza la escritura', async () => {
      const { e, cuenta } = await conAbonos(1)
      const antes = await completa(cuenta.id)
      await con(e, async (tx, _, abierta) => {
        await tx.$executeRaw`SAVEPOINT antes`
        // El error es el de la escritura, no el de apagar el permiso con la transacción ya abortada.
        expect(await falla(tx, abierta, { total: new Prisma.Decimal('100000000') })).toMatch(/overflow/)
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT antes`
        expect(await encendida(tx)).toBe(false)
      })
      expect(await completa(cuenta.id)).toEqual(antes)
    })

    it('si falla antes de llegar a la base, con la transacción viva', async () => {
      const { e } = await conAbonos(1)
      await con(e, async (tx, _, abierta) => {
        await tx.$executeRaw`SAVEPOINT antes`
        expect(await falla(tx, abierta, { productName: 1 as never })).toMatch(/productName/)
        expect(await encendida(tx)).toBe(false)
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT antes`
      })
    })
  })

  describe('cerrar sin cobro', () => {
    it.each([0, 1, 2, 3])('con %i abonos: venta de hoy, sin turno, caja ni cobro nuevo; repetirlo no hace nada', async n => {
      const turno = await prisma.shift.create({ data: { venueId: v, staffId, startTime: new Date(), status: 'OPEN' } })
      const { e, cuenta } = await conAbonos(n)
      const cajas = await prisma.cashDrawerEvent.count({ where: { venueId: v } })
      const desde = Date.now() - 1000

      const cierre = await perdonar(e)
      const { payments, ...pagada } = await completa(cuenta.id)
      expect(pagada).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED', shiftId: null, loyaltyStaffId: staffId })
      expect(importes(pagada)).toEqual([1000, 1000 - 100 * n, 100 * n, 100 * n, 0, 0])
      for (const fecha of [pagada.createdAt, pagada.completedAt, pagada.loyaltyEligibleAt]) {
        expect(+fecha!).toBeGreaterThan(desde)
        expect(+fecha!).toBeLessThan(Date.now() + 1000)
      }
      expect(payments).toHaveLength(n)
      expect(await vales(cuenta.id)).toBe(1)
      expect(await prisma.cashDrawerEvent.count({ where: { venueId: v } })).toBe(cajas)
      expect(await prisma.shift.findUniqueOrThrow({ where: { id: turno.id } })).toEqual(turno)
      expect(cierre).toMatchObject({ primeraVez: true, cuenta: { id: cuenta.id, paymentStatus: 'PAID' } })

      // Con la foto de cuando seguía abierta, como quien llega tarde.
      const ahora = await completa(cuenta.id)
      const otra = await enTx(tx => cerrarSinCobroEnTx(tx, cuenta, { staffId, conEfectos: true }))
      expect(otra.primeraVez).toBe(false)
      await trasCerrarSinCobro(v, otra)
      expect(await completa(cuenta.id)).toEqual(ahora)
      expect(await vales(cuenta.id)).toBe(1)
      await prisma.shift.delete({ where: { id: turno.id } })
    })

    it('con `conEfectos: false`, sin lealtad ni vale', async () => {
      const { e, cuenta } = await conAbonos(2)
      const cierre = await perdonar(e, false)
      expect(cierre!.primeraVez).toBe(false)
      expect(await completa(cuenta.id)).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED', loyaltyEligibleAt: null })
      expect(await vales(cuenta.id)).toBe(0)
    })

    it('si todavía debe, 409 y sigue abierta: el saldo no desaparece', async () => {
      const { e, cuenta } = await conAbonos(2)
      const antes = await completa(cuenta.id)
      await expect(con(e, (tx, _, abierta) => cerrarSinCobroEnTx(tx, abierta!, { staffId, conEfectos: true }))).rejects.toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_CHANGED',
        message: `A ${folioDeEncargo(e.number)} todavía le faltan $800.00: no se puede cerrar.`,
      })
      expect(await completa(cuenta.id)).toEqual(antes)
    })

    it('a quien sí cobra no le cambia nada: su cobro no liquida la que otros ya cubrían', async () => {
      const { e, cuenta } = await conAbonos(2)
      await con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, { renglones: [renglon(200)] }))
      const { id: paymentId, amount, tipAmount } = await mover(cuenta, 50, new Date())
      const cobro = { id: paymentId, amount, tipAmount, shiftId: null }
      const { firstSettlement } = await enTx(tx => settleStandalonePaymentInTx(tx, v, cuenta.id, cobro, staffId))
      expect(firstSettlement).toBe(false)
      expect(await completa(cuenta.id)).toMatchObject({ paymentStatus: 'PAID', loyaltyEligibleAt: null })
    })

    it('sin persona (lo aprobó el cliente desde su liga): se cierra igual', async () => {
      const { e, cuenta } = await conAbonos(1)
      const renglones = [renglon(100)]
      const cierre = await con(e, async (tx, _, abierta) => {
        const { cuenta: nueva } = await reescribirCuentaEnTx(tx, abierta!, { renglones })
        return cerrarSinCobroEnTx(tx, nueva, { staffId: null, conEfectos: true })
      })
      await trasCerrarSinCobro(v, cierre)
      const pagada = await completa(cuenta.id)
      // Quien la levantó y quien la vendió siguen siendo los mismos.
      const [createdById, servedById] = [e.createdByStaffId, e.sellerStaffId]
      expect(pagada).toMatchObject({ paymentStatus: 'PAID', loyaltyStaffId: null, servedById, createdById })
      expect(pagada.loyaltyEligibleAt).not.toBeNull()
    })
  })

  /** Con los cobros de verdad: cada uno pasa por «Pago manual», que también sabe dar los premios. */
  describe('puntos, sello, referido y vale: una sola vez', () => {
    const CODIGO = 'ENCARGOS-PRUEBA'
    let recomienda = ''
    beforeAll(async () => {
      const lealtad = { active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 0 }
      await prisma.loyaltyConfig.create({ data: { venueId: v, ...lealtad } })
      await activateReferralProgram({
        venueId: v,
        newCustomerDiscountPercent: 10,
        tier1ReferralsRequired: 50,
        tier2ReferralsRequired: 60,
        tier3ReferralsRequired: 70,
        tiers: [1, 2, 3].map(n => ({ tierLevel: n as 1 | 2 | 3, rewardType: 'PERCENT_COUPON' as const, rewardPercent: 10 + n })),
        rewardCouponExpiryDays: 90,
        codePrefix: 'ENCARGOS',
      })
      recomienda = await cliente(v, { referralCode: CODIGO })
    })

    const abonar = (orderId: string, amount: string, tipAmount = '0') =>
      createManualPayment(v, staffId, {
        ...{ orderId, amount, tipAmount, taxAmount: '0', discountAmount: '0' },
        method: 'BANK_TRANSFER',
        source: 'OTHER',
      })
    const premios = async (customerId: string, orderId: string) => {
      const { loyaltyPoints, totalVisits } = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
      const sellos = await prisma.stampEvent.count({ where: { orderId, type: 'EARN' } })
      const referidos = await prisma.referral.count({ where: { venueId: v, qualifyingOrderId: orderId, status: 'QUALIFIED' } })
      return { puntos: loyaltyPoints, visitas: totalVisits, sellos, referidos, vales: await vales(orderId) }
    }
    const NADA = { puntos: 0, visitas: 0, sellos: 0, referidos: 0, vales: 0 }

    it.each([2, 3])('con %i abonos, y dos personas la cierran a la vez', async n => {
      const e = await encargo()
      const { id } = await con(e, abrirCuentaEnTx)
      const capturedByStaffVenueId = ''
      await captureReferral({ venueId: v, referralCode: CODIGO, newCustomerId: e.customerId, capturedByStaffVenueId, intendedOrderId: id })
      const referidosAntes = (await prisma.customer.findUniqueOrThrow({ where: { id: recomienda } })).referralCount
      for (let i = 0; i < n; i++) await abonar(id, '100', i ? '0' : '15')
      expect(await premios(e.customerId, id)).toEqual(NADA)

      const [una, otra] = await cruzar(
        prisma,
        () => perdonar(e),
        () => perdonar(e),
        /WITH RECURSIVE input/, // `lockExistingOrderForPayment`
      )
      expect([una?.primeraVez, otra?.primeraVez]).toEqual([true, undefined])
      const unaVez = { puntos: 100 * n, visitas: 1, sellos: 1, referidos: 1, vales: 1 }
      expect(await premios(e.customerId, id)).toEqual(unaVez)
      // Y si el proceso repite lo de después del commit, tampoco.
      await trasCerrarSinCobro(v, una!)
      expect(await premios(e.customerId, id)).toEqual(unaVez)
      expect((await prisma.customer.findUniqueOrThrow({ where: { id: recomienda } })).referralCount).toBe(referidosAntes + 1)
    })

    it('cancelar quedándose con una parte no da ninguno', async () => {
      const e = await encargo()
      const { id } = await con(e, abrirCuentaEnTx)
      await abonar(id, '100')
      await abonar(id, '100')
      await perdonar(e, false)
      expect(await premios(e.customerId, id)).toEqual(NADA)
    })

    it('si falla uno, no truena y siguen los demás', async () => {
      const e = await encargo()
      const { id } = await con(e, abrirCuentaEnTx)
      await abonar(id, '100')
      await abonar(id, '100')
      const cierre = await cerrarPerdonada(e)
      const aplicar = jest.spyOn(inventoryPosting, 'applySalePosting').mockRejectedValueOnce(new Error('se cayó la base'))
      await trasCerrarSinCobro(v, cierre!)
      expect(aplicar.mock.calls).toEqual([[cierre!.postingId, staffId]])
      aplicar.mockRestore()
      expect(await premios(e.customerId, id)).toMatchObject({ puntos: 200, visitas: 1, sellos: 1 })
    })

    it('si los premios fallan después de cerrar, quedan pendientes para el barrido', async () => {
      const { e, cuenta } = await conAbonos(2)
      const falla = jest.spyOn(prisma.orderCustomer, 'findMany').mockRejectedValueOnce(new Error('se cayó la base'))
      await perdonar(e)
      falla.mockRestore()
      expect(await completa(cuenta.id)).toMatchObject({
        paymentStatus: 'PAID',
        loyaltyEligibleAt: expect.any(Date),
        loyaltyProcessedAt: null,
      })
    })
  })

  describe('dejar en $0', () => {
    /** Con el dinero ya regresado por la puerta de siempre: vuelve a deberse, y lleva su `reopenedAmount`. */
    const devuelto = async (mas: Partial<BorradorInput> = {}) => {
      const { e, cuenta } = await conAbonos(2, mas)
      for (const { id } of await prisma.payment.findMany({ where: { orderId: cuenta.id } }))
        await issueRefund({ ...DESDE_ENCARGOS, venueId: v, paymentId: id, amount: 10000, reason: 'CANCELLED_ORDER', staffId })
      return { e, cuenta }
    }
    const enCero = (e: WorkOrder) => con(e, (tx, tomado, abierta) => dejarEnCeroEnTx(tx, tomado, abierta!, 'Encargo cancelado'))
    const sobrepagos = async (orderId: string) =>
      (await prisma.$queryRawUnsafe<{ check: string; order_id: string }[]>(buildWatchdogSql().casos)).filter(f =>
        Object.values(f).includes(orderId),
      )

    it('`REFUNDED`, sin deber nada, un renglón de $0 con la tasa del encargo y sin `COMPLETED`', async () => {
      const { e, cuenta } = await devuelto({ ivaTratamiento: 'IVA_8' })
      await enCero(e)
      const { items, orderDiscounts, ...despues } = await completa(cuenta.id)
      expect(despues).toMatchObject({ paymentStatus: 'REFUNDED', payLater: false, status: 'CONFIRMED', completedAt: null })
      expect(despues.loyaltyEligibleAt).toBeNull()
      expect(importes(despues)).toEqual([0, 0, 0, 0, 0, 0])
      expect(items).toMatchObject([{ productName: 'Encargo cancelado', quantity: 1, ivaTratamiento: 'IVA_8', satProductKey: null }])
      expect(items.map(i => [+i.unitPrice, +i.total])).toEqual([[0, 0]])
      expect(orderDiscounts).toEqual([])
      expect(await vales(cuenta.id)).toBe(0)
    })

    it('entregada debiendo: deja de ser cuenta por cobrar', async () => {
      const e = await encargo()
      const { id } = await cuentaDeEncargo(e, { total: 1000, fiada: true })
      await enCero(e)
      expect(await completa(id)).toMatchObject({ paymentStatus: 'REFUNDED', payLater: false })
    })

    it('ni el barrido la cierra ni el vigilante la marca como cobrada de más; con dinero que llega tarde, sigue `REFUNDED` y el vigilante sí la ve', async () => {
      const { e, cuenta } = await devuelto()
      const devoluciones = await prisma.payment.findMany({ where: { orderId: cuenta.id, type: 'REFUND' } })
      expect(devoluciones.map(p => Number(p.reopenedAmount))).toEqual([100, 100])
      await enCero(e)
      await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '2 days' WHERE id = ${cuenta.id}`
      const delBarrido = await findPaidButOpenOrders(prisma, { graceMs: 0, limit: 10_000 })
      expect(delBarrido.filter(c => c.id === cuenta.id)).toEqual([])
      expect(await sobrepagos(cuenta.id)).toEqual([])

      const { id: paymentId, amount, tipAmount } = await mover(cuenta, 250, new Date(), { method: 'CREDIT_CARD', fundsFlow: null })
      await enTx(tx => settleStandalonePaymentInTx(tx, v, cuenta.id, { id: paymentId, amount, tipAmount, shiftId: null }, staffId))
      expect(await completa(cuenta.id)).toMatchObject({ paymentStatus: 'REFUNDED', status: 'CONFIRMED', loyaltyEligibleAt: null })
      expect(await sobrepagos(cuenta.id)).toMatchObject([{ check: 'SOBREPAGO' }])
    })

    it('con dinero sin regresar: 409 y nada cambia', async () => {
      const { e, cuenta } = await conAbonos(2)
      const antes = await completa(cuenta.id)
      await expect(enCero(e)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_PRICE_BELOW_PAID' })
      expect(await completa(cuenta.id)).toEqual(antes)
    })
  })

  it('ningún reporte de un día anterior cambia: ni al reescribir, ni al perdonar, ni al dejarla en $0', async () => {
    const { e } = await conAbonos(2, { ivaTratamiento: 'IVA_8' })
    const cancelado = await conAbonos(2, { ivaTratamiento: 'IVA_8' })
    const dia = diaDeNegocioDe(HACE_UN_MES, ZONA)
    const foto = async () => ({
      resumen: await getSalesSummary(v, {
        startDate: inicioDelDiaDeNegocio(dia, ZONA).toISOString(),
        endDate: finDelDiaDeNegocio(dia, ZONA).toISOString(),
        timezone: ZONA,
        diaDeNegocio: true,
        includePrepaid: true,
        includeChannelBreakdown: true,
      }),
      // Trae el IVA de los abonos de ese día, por tasa.
      resultados: await getIncomeStatement(v, { from: dia, to: dia }),
    })
    const antes = await foto()
    expect(antes.resumen.summary.workOrderPayments).toBeGreaterThanOrEqual(400)
    expect(antes.resultados.revenue.taxByRate['0.08']).toBeGreaterThan(0)

    const renglones = [renglon(700, { ivaTratamiento: 'IVA_8' }), renglon(500.5, { ivaTratamiento: 'IVA_8' })]
    await con(e, (tx, _, abierta) => reescribirCuentaEnTx(tx, abierta!, { renglones }))
    expect(await foto()).toEqual(antes)
    await perdonar(e)
    expect(await foto()).toEqual(antes)
    for (const { id } of await prisma.payment.findMany({ where: { orderId: cancelado.cuenta.id } }))
      await issueRefund({ ...DESDE_ENCARGOS, venueId: v, paymentId: id, amount: 10000, reason: 'CANCELLED_ORDER', staffId })
    expect(await foto()).toEqual(antes)
    await con(cancelado.e, (tx, tomado, abierta) => dejarEnCeroEnTx(tx, tomado, abierta!, 'Encargo cancelado'))
    expect(await foto()).toEqual(antes)

    // Y lo perdonado sale en «Descuentos» de hoy una sola vez: $1,200.50 − $1,000.50.
    const hoy = hoyDeNegocio(ZONA)
    const { summary } = await getSalesSummary(v, {
      startDate: inicioDelDiaDeNegocio(hoy, ZONA).toISOString(),
      endDate: finDelDiaDeNegocio(hoy, ZONA).toISOString(),
      timezone: ZONA,
      diaDeNegocio: true,
    })
    const ventas = await prisma.order.aggregate({
      where: { venueId: v, paymentStatus: 'PAID', createdAt: { gte: inicioDelDiaDeNegocio(hoy, ZONA) } },
      _sum: { subtotal: true, discountAmount: true },
    })
    expect([summary.grossSales, summary.discounts].map(n => Math.abs(n!))).toEqual([+ventas._sum.subtotal!, +ventas._sum.discountAmount!])
  })

  describe('lo recibido antes de usar Avoqado', () => {
    const conAntes = async (receivedBefore: number, lines?: RenglonInput[], mas?: Partial<BorradorInput>) => {
      const { id } = await encargo(lines, mas)
      return prisma.workOrder.update({ where: { id }, data: { receivedBefore } })
    }

    it('$300 de $1,000: un renglón «Saldo de E-0142 · Anillo» de $700', async () => {
      const e = await conAntes(300)
      const { items, ...cuenta } = await completa((await con(e, abrirCuentaEnTx)).id)
      expect(importes(cuenta)).toEqual([700, 0, 700, 0, 700, 0])
      expect(items.map(i => [i.productName, i.quantity, +i.unitPrice, +i.total, i.ivaTratamiento])).toEqual([
        [`Saldo de ${folioDeEncargo(e.number)} · Anillo`, 1, 700, 700, 'IVA_16'],
      ])
    })

    it('con varias piezas, el nombre de la primera, como en la lista; las claves del SAT, sólo si todas son las mismas', async () => {
      const claves = { satProductKey: '54101600', satUnitKey: 'H87' }
      const uno = (title: string, mas: object) => pieza({ title, lines: [{ concept: 'Hechura', quantity: 1, unitPrice: 500, ...mas }] })
      const abrir = async (...pieces: BorradorInput['pieces']) =>
        (await completa((await con(await conAntes(300, undefined, { pieces }), abrirCuentaEnTx)).id)).items
      expect(await abrir(uno('Anillo', claves), uno('Arete', claves))).toMatchObject([
        { productName: expect.stringMatching(/^Saldo de E-\d+ · Anillo$/), ...claves },
      ])
      for (const otra of [{}, { ...claves, satUnitKey: 'E48' }])
        expect(await abrir(uno('Anillo', claves), uno('Arete', otra))).toMatchObject([{ satProductKey: null, satUnitKey: null }])
    })

    it('$0 antes: como si no dijera nada', async () => {
      const { items } = await completa((await con(await conAntes(0), abrirCuentaEnTx)).id)
      expect(items).toMatchObject([{ productName: 'Anillo · Hechura' }])
    })

    it('si sólo falta $0.01 no se abre: 400; con $0.02, sí', async () => {
      const e = await conAntes(999.99)
      await expect(con(e, abrirCuentaEnTx)).rejects.toMatchObject(unCentavo(e))
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(0)
      expect(importes(await con(await conAntes(999.98), abrirCuentaEnTx))).toEqual([0.02, 0, 0.02, 0, 0.02, 0])
    })

    it('si lo de antes cubre todo, no hay cuenta que abrir', async () => {
      const e = await conAntes(1000)
      await expect(con(e, abrirCuentaEnTx)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Este encargo ya no debe nada: no hay nada que cobrar.',
      })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(0)
    })
  })

  it('la cuenta dice quién levantó el encargo y, si no se sabe, quién la abrió; cerrarla no lo cambia', async () => {
    const quien = await persona(v)
    for (const autor of [staffId, null]) {
      const { id: workOrderId } = await encargo()
      const e = await prisma.workOrder.update({ where: { id: workOrderId }, data: { createdByStaffId: autor } })
      const { id } = await con(e, (tx, tomado, cuenta) => abrirCuentaEnTx(tx, tomado, cuenta, quien))
      await perdonar(e)
      expect(await completa(id)).toMatchObject({ createdById: autor ?? quien, paymentStatus: 'PAID' })
    }
  })

  describe('el Adicional', () => {
    const adicional = (e: WorkOrder, monto: number, motivo = 'corrección de un abono') =>
      con(e, (tx, tomado, abierta) =>
        abrirAdicionalEnTx(tx, tomado, abierta, { monto: new Prisma.Decimal(monto), motivo, creadaPor: staffId }),
      )
    const yaPagada = async (mas: Partial<BorradorInput> = {}) => {
      const e = await encargo([{ concept: 'Hechura', quantity: 1, unitPrice: 1000, satProductKey: '54101600', satUnitKey: 'H87' }], mas)
      const abonos = [{ importe: 1000, cuando: HACE_UN_MES }]
      return { e, pagada: await cuentaDeEncargo(e, { total: 1000, abonos, pagadaEn: HACE_UN_MES }) }
    }

    it('sin cuenta abierta nace con su propio folio, su motivo y los datos del encargo; la venta cerrada no cambia', async () => {
      const { e, pagada } = await yaPagada({ ivaTratamiento: 'IVA_8' })
      const antes = await completa(pagada.id)
      const folio = folioDeEncargo(e.number)

      const nueva = await adicional(e, 900)
      const { items, ...cuenta } = await completa(nueva.id)
      expect(cuenta).toMatchObject({
        orderNumber: `${folio}-2`,
        workOrderId: e.id,
        paymentStatus: 'PENDING',
        status: 'CONFIRMED',
        payLater: false,
        contratoDePrecio: 'IVA_INCLUIDO',
        customerId: e.customerId,
        customerName: e.customerName,
        createdById: staffId,
      })
      expect(importes(cuenta)).toEqual([900, 0, 900, 0, 900, 0])
      expect(items).toMatchObject([
        {
          productName: `Adicional de ${folio}: corrección de un abono`,
          categoryName: 'Encargos',
          ivaTratamiento: 'IVA_8',
          satProductKey: '54101600',
          satUnitKey: 'H87',
        },
      ])
      expect(await prisma.orderCustomer.count({ where: { orderId: nueva.id, customerId: e.customerId, isPrimary: true } })).toBe(1)
      expect([esAdicional(e, nueva), esAdicional(e, pagada)]).toEqual([true, false])
      expect(await completa(pagada.id)).toEqual(antes)
    })

    it('con una abierta se le suma; cerrada ésa, la que sigue es la `-3`', async () => {
      const { e } = await yaPagada()
      const folio = folioDeEncargo(e.number)
      const segunda = await adicional(e, 200)
      await mover(segunda, 50, new Date())
      const misma = await adicional(e, 30.5, 'cambio de piedra')
      expect(misma.id).toBe(segunda.id)
      expect(importes(misma)).toEqual([230.5, 0, 230.5, 50, 180.5, 0])
      expect((await completa(misma.id)).items.map(i => [i.sequence, i.productName, +i.total, i.satProductKey])).toEqual([
        [0, `Adicional de ${folio}: corrección de un abono`, 200, '54101600'],
        [1, `Adicional de ${folio}: cambio de piedra`, 30.5, '54101600'],
      ])
      await perdonar(e)
      expect(await adicional(e, 10)).toMatchObject({ orderNumber: `${folio}-3` })
    })

    it('con la principal abierta, también se le suma a ésa', async () => {
      const { e, cuenta } = await conAbonos(2)
      const misma = await adicional(e, 100)
      expect(misma).toMatchObject({ id: cuenta.id, orderNumber: folioDeEncargo(e.number) })
      expect(importes(misma)).toEqual([1100, 0, 1100, 200, 900, 0])
    })

    it('dos personas a la vez: una sola cuenta, con los dos', async () => {
      const { e } = await yaPagada()
      const [una, otra] = await cruzar(
        prisma,
        () => adicional(e, 100),
        () => adicional(e, 200),
        /"WorkOrder".*FOR UPDATE/,
      )
      expect(otra.id).toBe(una.id)
      expect(importes(otra)).toEqual([300, 0, 300, 0, 300, 0])
    })

    it('sin que haya existido la principal truena, y la principal todavía se puede abrir', async () => {
      const e = await encargo()
      const error = await adicional(e, 100).catch(err => err)
      expect(error).toMatchObject({ message: `${folioDeEncargo(e.number)} todavía no tiene cuenta: no lleva Adicional.` })
      // Es un error de quien llama, no algo que se le explique a una persona.
      expect(error).not.toHaveProperty('statusCode')
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(0)
      expect(await con(e, abrirCuentaEnTx)).toMatchObject({ orderNumber: folioDeEncargo(e.number) })
    })

    it('uno sin abonos que ya no va queda en $0 con el texto de quien lo quita, y el siguiente sigue la cuenta', async () => {
      const { e, pagada } = await yaPagada()
      const antes = await completa(pagada.id)
      const { id } = await adicional(e, 200)
      await con(e, (tx, tomado, abierta) => dejarEnCeroEnTx(tx, tomado, abierta!, 'Adicional sin efecto'))
      expect(await completa(id)).toMatchObject({ paymentStatus: 'REFUNDED', items: [{ productName: 'Adicional sin efecto' }] })
      expect(await completa(pagada.id)).toEqual(antes)
      expect(await adicional(e, 50)).toMatchObject({ orderNumber: `${folioDeEncargo(e.number)}-3` })
    })

    it.each([0, 0.01, -5])('de $%d no se abre: nadie podría cobrarlo', async monto => {
      const { e } = await yaPagada()
      await expect(adicional(e, monto)).rejects.toMatchObject({ statusCode: 400, code: 'WORK_ORDER_AMOUNT' })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(1)
    })
  })
})
