import type { Prisma } from '@prisma/client'
import { getOrderSourcesBreakdown } from '@/jobs/nightly-sales-summary.job'
import { getSalesSummary, type SalesSummaryFilters } from '@/services/dashboard/sales-summary.dashboard.service'
import { encargosDelPeriodo } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import {
  abrirCasosDeAnticiposSinAplicar,
  CATEGORIA_ANTICIPO_SIN_APLICAR,
  llaveDeAnticipoSinAplicar,
} from '@/services/moneyCases/anticiposSinAplicar'
import {
  abrirCasosDeAnticiposSinRespuesta,
  CATEGORIA_SOBRANTE_DEL_ANTICIPO,
  llaveDeSobranteDelAnticipo,
} from '@/services/moneyCases/anticiposSinRespuesta'
import { sumarFilas, ventasPorSucursal } from '@/services/negocios/ventasPorSucursal'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120_000)

const MEXICO = 'America/Mexico_City'
/** Del lunes 2 al domingo 8 de marzo de 2026. */
const SEMANA = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08']
const [LUNES, MARTES, MIERCOLES, JUEVES, VIERNES, SABADO] = SEMANA
const FEBRERO = ['2026-02-01', '2026-02-28'] as const
const MARZO = ['2026-03-01', '2026-03-31'] as const
/** Hora de la Ciudad de México, que no cambia de horario. */
const a = (dia: string, hora = '12:00:00.000') => new Date(`${dia}T${hora}-06:00`)

/** Lo que enseña el Resumen de un rango. */
type Celda = {
  abonos: number
  /** Cuántos abonos entraron, y cuánto se devolvió de ellos. */
  abonosNumero: number
  abonosDevueltos: number
  ventas: number
  reembolsos: number
  numeroDeReembolsos: number
  propinas: number
  comisiones: number
  deTerceros: number
  yaRecibido: number
  neto: number
  numeroDeVentas: number
  cobros: number
}
const EN_CERO: Celda = {
  abonos: 0,
  abonosNumero: 0,
  abonosDevueltos: 0,
  ventas: 0,
  reembolsos: 0,
  numeroDeReembolsos: 0,
  propinas: 0,
  comisiones: 0,
  deTerceros: 0,
  yaRecibido: 0,
  neto: 0,
  numeroDeVentas: 0,
  cobros: 0,
}
const CAMPOS = Object.keys(EN_CERO) as (keyof Celda)[]
const centavos = (n: number) => Math.round(n * 100) / 100
const suma = (filas: object[], campo: string) =>
  centavos(filas.reduce((t: number, f) => t + Number((f as Record<string, unknown>)[campo]), 0))

/**
 * Encargos, bloque 1a-2: el dinero que entra antes de la venta sale en su día como «Abonos de encargos» y se resta el día de la venta como
 * «Ya lo habías recibido». La regla: abonos + neto cobrado = lo que entró, en cualquier rango de días de negocio completos.
 */
describe('Encargos: lo recibido antes de la venta', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const conCasos: string[] = []
  const borrarAlFinal: (() => Promise<unknown>)[] = []
  afterAll(async () => {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: conCasos } } })
    await limpiar()
    for (const borrar of borrarAlFinal) await borrar()
  })

  const encargo = async (v: string, cuenta: Parameters<typeof cuentaDeEncargo>[1]) => {
    const { id } = await crearEncargo(v, alta(await cliente(v)), { staffId: await persona(), verCostos: false, verLiga: false })
    return cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), cuenta)
  }

  /** Cierra sin cobro, como Encargos: ajusta el contenido, la deja pagada y al final le pone la fecha (la base pone la de este instante). */
  const cerrar = (id: string, cuando: Date, contenido: Prisma.OrderUncheckedUpdateInput = {}) =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      await tx.order.update({ where: { id }, data: { ...contenido, paymentStatus: 'PAID', status: 'COMPLETED' } })
      await tx.order.update({ where: { id }, data: { createdAt: cuando } })
    })

  /** Un movimiento suelto. Negativo y sin más: una devolución que no vuelve a deberse, como la de una venta ya pagada. */
  const mover = (
    { id: orderId, venueId }: { id: string; venueId: string },
    amount: number,
    createdAt: Date,
    mas: Partial<Prisma.PaymentUncheckedCreateInput> = {},
  ) =>
    prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount,
        netAmount: amount,
        feePercentage: 0,
        feeAmount: 0,
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: amount < 0 ? 'REFUND' : 'REGULAR',
        createdAt,
        ...mas,
      },
    })

  const resumen = (v: string, zona: string, [desde, hasta]: readonly [string, string], mas: Partial<SalesSummaryFilters> = {}) =>
    getSalesSummary(v, {
      startDate: inicioDelDiaDeNegocio(desde, zona).toISOString(),
      endDate: finDelDiaDeNegocio(hasta, zona).toISOString(),
      timezone: zona,
      diaDeNegocio: true,
      includePrepaid: true,
      includeChannelBreakdown: true,
      ...mas,
    })

  /** Lo que de verdad entró, sin pasar por ningún reporte: importe y propina, con su signo, a la hora en que se cobró. */
  const loQueEntro = async (venueId: string, desde: Date, hasta: Date) => {
    const cobros = await prisma.payment.findMany({ where: { venueId, status: 'COMPLETED' } })
    return suma(
      cobros
        .filter(p => (p.clientCreatedAt ?? p.createdAt) >= desde && (p.clientCreatedAt ?? p.createdAt) <= hasta)
        .map(p => ({ total: Number(p.amount) + Number(p.tipAmount) })),
      'total',
    )
  }

  /** La regla, y que cada pantalla que reparte la cabecera la sume. Contesta la celda del rango. */
  const cuadra = async (v: string, zona: string, rango: readonly [string, string]): Promise<Celda> => {
    const [desde, hasta] = [inicioDelDiaDeNegocio(rango[0], zona), finDelDiaDeNegocio(rango[1], zona)]
    const { summary, byPeriod, byChannel, byOrderType, channelBreakdownOutOfSync } = await resumen(v, zona, rango, {
      reportType: rango[0] === rango[1] ? 'hours' : 'days',
    })
    const comisiones = summary.platformFees + summary.tenderCommissions!
    expect({ rango, entro: centavos((summary.workOrderPayments ?? 0) + summary.totalCollected + comisiones) }).toEqual({
      rango,
      entro: await loQueEntro(v, desde, hasta),
    })

    const deLaCabecera = (campos: string[]) => Object.fromEntries(campos.map(c => [c, centavos((summary as any)[c])]))
    const deLaTabla = (filas: object[], campos: string[]) => Object.fromEntries(campos.map(c => [c, suma(filas, c)]))
    const comunes = ['grossSales', 'discounts', 'refunds', 'netSales', 'tips', 'platformFees', 'tenderCommissions', 'totalCollected']
    const deBarras = [...comunes, 'netProfit', 'transactionCount', 'unpaidSales']
    const barras = byPeriod!.map(p => p.metrics)
    expect({ rango, barras: deLaTabla(barras, deBarras) }).toEqual({ rango, barras: deLaCabecera(deBarras) })
    const deCanal = [...comunes, 'orderCount', 'transactionCount', 'refundCount']
    for (const tabla of [byChannel!, byOrderType!])
      expect({ rango, tabla: deLaTabla(tabla, deCanal) }).toEqual({ rango, tabla: deLaCabecera(deCanal) })
    expect(channelBreakdownOutOfSync).toBeUndefined()

    const deSucursal = ['grossSales', 'discounts', 'refunds', 'netSales']
    expect({ rango, ...deLaTabla([sumarFilas(await ventasPorSucursal([v], zona, desde, hasta, 'day'))], deSucursal) }).toEqual({
      rango,
      ...deLaCabecera(deSucursal),
    })
    const correo = await getOrderSourcesBreakdown(v, desde, hasta, zona)
    expect({ rango, correo: [suma(correo, 'netSales'), suma(correo, 'orders')] }).toEqual({
      rango,
      correo: [centavos(summary.netSales!), summary.orderCount],
    })
    const deEncargos = (await encargosDelPeriodo([v], zona, desde, hasta)).get(v)!
    expect({ rango, ...deEncargos, ventas: centavos(deEncargos.ventas - deEncargos.devueltoDeVentas) }).toEqual({
      rango,
      ventas: centavos(summary.netSales!),
      numero: summary.orderCount,
      devueltoDeVentas: centavos(summary.refunds),
      devolucionesDeVentas: summary.refundCount,
      abonos: summary.workOrderPayments,
      abonosNumero: summary.workOrderPaymentsCount,
      abonosDevueltos: summary.workOrderPaymentsRefunded,
    })

    return {
      abonos: summary.workOrderPayments!,
      abonosNumero: summary.workOrderPaymentsCount!,
      abonosDevueltos: summary.workOrderPaymentsRefunded!,
      ventas: centavos(summary.netSales!),
      reembolsos: centavos(summary.refunds),
      numeroDeReembolsos: summary.refundCount!,
      propinas: centavos(summary.tips),
      comisiones: centavos(summary.platformFees),
      deTerceros: centavos(summary.tenderCommissions!),
      yaRecibido: summary.workOrderPaymentsApplied!,
      neto: centavos(summary.totalCollected),
      numeroDeVentas: summary.orderCount!,
      cobros: summary.transactionCount,
    }
  }

  /** Cada día de la semana y los demás que digan algo; y juntos, la semana y los dos meses. El día que no se dice va en ceros. */
  const comprobar = async (v: string, dias: Record<string, Partial<Celda>>, zona = MEXICO) => {
    const esperado = (dia: string): Celda => ({ ...EN_CERO, ...dias[dia] })
    const juntos = ([desde, hasta]: readonly [string, string]) =>
      Object.fromEntries(
        CAMPOS.map(c => [
          c,
          suma(
            Object.keys(dias)
              .filter(d => d >= desde && d <= hasta)
              .map(esperado),
            c,
          ),
        ]),
      )
    for (const dia of new Set([...SEMANA, ...Object.keys(dias)]))
      expect({ dia, ...(await cuadra(v, zona, [dia, dia])) }).toEqual({ dia, ...esperado(dia) })
    for (const rango of [[LUNES, SEMANA[6]], FEBRERO, MARZO] as const)
      expect({ rango, ...(await cuadra(v, zona, rango)) }).toEqual({ rango, ...juntos(rango) })
  }

  const CASOS: Record<string, { arma: (v: string) => Promise<unknown>; dias: Record<string, Partial<Celda>> }> = {
    'la tabla del diseño: $300 el lunes, $700 el viernes y el sábado se devuelven $100': {
      arma: async v => {
        const cuenta = await encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: 700, cuando: a(VIERNES), metodo: 'CREDIT_CARD' },
          ],
          pagadaEn: a(VIERNES),
        })
        await mover(cuenta, -100, a(SABADO))
      },
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [VIERNES]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
        [SABADO]: { ventas: -100, reembolsos: 100, numeroDeReembolsos: 1, neto: -100 },
      },
    },
    'el martes se le regresan $100 del abono: se resta lo recibido menos lo devuelto': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: -100, cuando: a(MARTES) },
            { importe: 800, cuando: a(VIERNES) },
          ],
          pagadaEn: a(VIERNES),
        }),
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [MARTES]: { abonos: -100, abonosDevueltos: 100 },
        [VIERNES]: { ventas: 1000, yaRecibido: 200, neto: 800, numeroDeVentas: 1, cobros: 1 },
      },
    },
    'se le regresan el mismo viernes, antes de liquidar: no es adelantado y entra en el neto de ese día': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: -100, cuando: a(VIERNES, '09:00:00.000') },
            { importe: 800, cuando: a(VIERNES) },
          ],
          pagadaEn: a(VIERNES),
        }),
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [VIERNES]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
      },
    },
    'tres abonos el día en que se liquida: una venta y ninguna resta': {
      arma: v =>
        encargo(v, {
          total: 900,
          abonos: ['09', '10', '11'].map(h => ({ importe: 300, cuando: a(VIERNES, `${h}:00:00.000`) })),
          pagadaEn: a(VIERNES, '11:00:00.000'),
        }),
      dias: { [VIERNES]: { ventas: 900, neto: 900, numeroDeVentas: 1, cobros: 3 } },
    },
    'abono el viernes en la noche y saldo a las 3:59 del sábado: el mismo día de negocio': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(VIERNES, '20:00:00.000') },
            { importe: 700, cuando: a(SABADO, '03:59:00.000') },
          ],
          pagadaEn: a(SABADO, '03:59:00.000'),
        }),
      dias: { [VIERNES]: { ventas: 1000, neto: 1000, numeroDeVentas: 1, cobros: 2 } },
    },
    'abono el viernes en la noche y saldo a las 4:01 del sábado: ya es otro día': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(VIERNES, '20:00:00.000') },
            { importe: 700, cuando: a(SABADO, '04:01:00.000') },
          ],
          pagadaEn: a(SABADO, '04:01:00.000'),
        }),
      dias: {
        [VIERNES]: { abonos: 300, abonosNumero: 1 },
        [SABADO]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
      },
    },
    'el saldo entra un milisegundo antes de las 4:00 y la base la marca pagada un milisegundo después': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [{ importe: 1000, cuando: a(SABADO, '03:59:59.999') }],
          pagadaEn: a(SABADO, '04:00:00.000'),
        }),
      dias: {
        [VIERNES]: { abonos: 1000, abonosNumero: 1 },
        [SABADO]: { ventas: 1000, yaRecibido: 1000, numeroDeVentas: 1 },
      },
    },
    'propina y comisiones en el abono: la propina es de su día; las comisiones, del día de la venta': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            {
              importe: 300,
              propina: 20,
              cuando: a(LUNES),
              metodo: 'CREDIT_CARD',
              mas: { fundsFlow: 'AVOQADO_PROCESSED', feeAmount: 9.5, tenderCommissionAmount: 15 },
            },
            {
              importe: 700,
              propina: 30,
              cuando: a(VIERNES),
              metodo: 'CREDIT_CARD',
              mas: { fundsFlow: 'AVOQADO_PROCESSED', feeAmount: 21, tenderCommissionAmount: 35 },
            },
          ],
          pagadaEn: a(VIERNES),
        }),
      dias: {
        [LUNES]: { abonos: 320, abonosNumero: 1 },
        [VIERNES]: {
          ventas: 1000,
          propinas: 30,
          comisiones: 30.5,
          deTerceros: 50,
          yaRecibido: 300,
          neto: 649.5,
          numeroDeVentas: 1,
          cobros: 1,
        },
      },
    },
    'un abono con propina devuelto un día antes de la venta: negativo en abonos y nada en reembolsos': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, propina: 20, cuando: a(LUNES) },
            { importe: -300, propina: -20, cuando: a(JUEVES) },
            { importe: 1000, cuando: a(VIERNES) },
          ],
          pagadaEn: a(VIERNES),
        }),
      dias: {
        [LUNES]: { abonos: 320, abonosNumero: 1 },
        [JUEVES]: { abonos: -320, abonosDevueltos: 320 },
        [VIERNES]: { ventas: 1000, neto: 1000, numeroDeVentas: 1, cobros: 1 },
      },
    },
    'cancelada en $0: nunca fue venta, y lo que se le regresa después tampoco es reembolso de ventas': {
      arma: async v => {
        const cuenta = await encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, propina: 20, cuando: a(LUNES), mas: { fundsFlow: 'AVOQADO_PROCESSED', feeAmount: 9 } },
            { importe: 200, cuando: a(MARTES) },
            { importe: -300, propina: -20, cuando: a(MIERCOLES) },
          ],
        })
        await prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
          await tx.order.update({
            where: { id: cuenta.id },
            data: { subtotal: 0, total: 0, remainingBalance: 0, paymentStatus: 'REFUNDED' },
          })
        })
        // Con la cuenta ya cerrada, la devolución no reabre nada (`saldoQueReabreElReembolso`).
        await mover(cuenta, -200, a(JUEVES))
      },
      dias: {
        [LUNES]: { abonos: 320, abonosNumero: 1 },
        [MARTES]: { abonos: 200, abonosNumero: 1 },
        [MIERCOLES]: { abonos: -320, abonosDevueltos: 320 },
        [JUEVES]: { abonos: -200, abonosDevueltos: 200 },
      },
    },
    'cancelada quedándose con $200: se regresan $100 y el «Cargo por cancelación» es la venta de ese día': {
      arma: v =>
        encargo(v, {
          total: 200,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: -100, cuando: a(MIERCOLES) },
          ],
          pagadaEn: a(MIERCOLES),
        }),
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [MIERCOLES]: { ventas: 200, yaRecibido: 300, neto: -100, numeroDeVentas: 1 },
      },
    },
    'cancelada quedándose con $200, y los $100 regresan un día antes de cerrar': {
      arma: async v => {
        const { id } = await encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: -100, cuando: a(MIERCOLES) },
          ],
        })
        await cerrar(id, a(JUEVES), { subtotal: 200, total: 200, remainingBalance: 0 })
      },
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [MIERCOLES]: { abonos: -100, abonosDevueltos: 100 },
        [JUEVES]: { ventas: 200, yaRecibido: 200, numeroDeVentas: 1 },
      },
    },
    'perdonada en otro mes: la venta es del día en que se perdona, por lo que sí pagó': {
      arma: async v => {
        const { id } = await encargo(v, { total: 1000, abonos: [{ importe: 300, cuando: a('2026-02-10') }], fiada: true })
        await cerrar(id, a(MIERCOLES), { discountAmount: 700, total: 300, remainingBalance: 0 })
      },
      dias: {
        '2026-02-10': { abonos: 300, abonosNumero: 1 },
        [MIERCOLES]: { ventas: 300, yaRecibido: 300, numeroDeVentas: 1 },
      },
    },
    'un abono sin internet cuenta el día en que se cobró, no el día en que llegó': {
      arma: v =>
        encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(VIERNES, '10:00:00.000'), mas: { clientCreatedAt: a(JUEVES, '23:00:00.000') } },
            { importe: 700, cuando: a(VIERNES) },
          ],
          pagadaEn: a(VIERNES),
        }),
      dias: {
        [JUEVES]: { abonos: 300, abonosNumero: 1 },
        [VIERNES]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
      },
    },
    'una venta que se devuelve completa sigue siendo venta: sus reembolsos son de su día': {
      arma: async v => {
        const cuenta = await encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, cuando: a(LUNES) },
            { importe: 700, cuando: a(MIERCOLES) },
          ],
          pagadaEn: a(MIERCOLES),
        })
        // El primer intento falló: no salió nada.
        await mover(cuenta, -1000, a(VIERNES), { status: 'FAILED' })
        await mover(cuenta, -1000, a(SABADO))
      },
      dias: {
        [LUNES]: { abonos: 300, abonosNumero: 1 },
        [MIERCOLES]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
        [SABADO]: { ventas: -1000, reembolsos: 1000, numeroDeReembolsos: 1, neto: -1000 },
      },
    },
    'una venta que se devuelve completa con sus propinas: el reembolso es la venta y la propina baja una vez': {
      arma: async v => {
        const cuenta = await encargo(v, {
          total: 1000,
          abonos: [
            { importe: 300, propina: 20, cuando: a(LUNES) },
            { importe: 700, propina: 30, cuando: a(MIERCOLES) },
          ],
          pagadaEn: a(MIERCOLES),
        })
        await mover(cuenta, -1000, a(SABADO), { tipAmount: -50 })
      },
      dias: {
        [LUNES]: { abonos: 320, abonosNumero: 1 },
        [MIERCOLES]: { ventas: 1000, propinas: 30, yaRecibido: 300, neto: 730, numeroDeVentas: 1, cobros: 1 },
        [SABADO]: { ventas: -1000, reembolsos: 1000, numeroDeReembolsos: 1, propinas: -50, neto: -1050 },
      },
    },
  }

  it.each(Object.keys(CASOS))('%s', async nombre => {
    const v = await sucursal()
    await CASOS[nombre].arma(v)
    await comprobar(v, CASOS[nombre].dias)
  })

  it('el saldo cobrado dos veces y devuelto una: no es reembolso, y la semana cuadra', async () => {
    const v = await sucursal()
    const cuenta = await encargo(v, {
      total: 1000,
      abonos: [
        { importe: 300, cuando: a(LUNES) },
        { importe: 700, cuando: a(VIERNES) },
      ],
      pagadaEn: a(VIERNES),
    })
    await mover(cuenta, 700, a(VIERNES, '12:01:00.000'))
    await mover(cuenta, -700, a(SABADO))

    // Por día no: lo que sobra no es venta (hz:89d0c1e8:D2), así que ni sale en el neto del viernes ni se resta el sábado.
    const delDia = async (dia: string) => (await resumen(v, MEXICO, [dia, dia])).summary
    expect(await delDia(VIERNES)).toMatchObject({ netSales: 1000, refunds: 0, totalCollected: 700 })
    expect(await delDia(SABADO)).toMatchObject({ netSales: 0, refunds: 0, refundCount: 0, totalCollected: 0 })
    expect(await cuadra(v, MEXICO, [LUNES, SEMANA[6]])).toEqual({
      ...EN_CERO,
      abonos: 300,
      abonosNumero: 1,
      ventas: 1000,
      yaRecibido: 300,
      neto: 700,
      numeroDeVentas: 1,
      cobros: 2,
    })
  })

  it('un cobro sin aprobar que sí costó: su comisión se queda con la venta', async () => {
    const v = await sucursal()
    const code = `itest-encargos-${v}`
    const { id: providerId } = await prisma.paymentProvider.create({ data: { code, name: 'ITEST', type: 'PAYMENT_PROCESSOR' } })
    const { id: aggregatorId } = await prisma.aggregator.create({ data: { name: code, baseFees: {} } })
    const { id: comercio } = await prisma.merchantAccount.create({
      data: { providerId, aggregatorId, externalMerchantId: code, credentialsEncrypted: {} },
    })
    borrarAlFinal.push(
      () => prisma.merchantAccount.deleteMany({ where: { id: comercio } }),
      () => prisma.aggregator.deleteMany({ where: { id: aggregatorId } }),
      () => prisma.paymentProvider.deleteMany({ where: { id: providerId } }),
    )
    const costo = (venueChargeAmount: number, venueFixedFee: number): Partial<Prisma.PaymentUncheckedCreateInput> => ({
      transactionCost: {
        create: {
          merchantAccountId: comercio,
          transactionType: 'CREDIT',
          amount: 300,
          providerRate: 0,
          providerCostAmount: 0,
          venueRate: 0,
          venueChargeAmount,
          venueFixedFee,
          grossProfit: 0,
          profitMargin: 0,
        },
      },
    })
    await encargo(v, {
      total: 1000,
      abonos: [
        { importe: 300, cuando: a(LUNES), mas: costo(7.125, 1) },
        { importe: 700, cuando: a(VIERNES), mas: costo(16.625, 1) },
      ],
      pagadaEn: a(VIERNES),
    }).then(cuenta => mover(cuenta, 300, a(LUNES), { status: 'FAILED', ...costo(2, 0) }))

    await comprobar(v, {
      [LUNES]: { abonos: 300, abonosNumero: 1 },
      // 8.13 + 17.63 + 2: cada cobro al centavo, como se liquida (hz:1764cda1:D2)
      [VIERNES]: { ventas: 1000, comisiones: 27.76, yaRecibido: 300, neto: 672.24, numeroDeVentas: 1, cobros: 1 },
    })
  })

  it('un mes cerrado contesta lo mismo antes y después de liquidar, también con su comisión de terceros', async () => {
    const v = await sucursal()
    const cuenta = await encargo(v, {
      total: 1000,
      abonos: [
        {
          importe: 300,
          propina: 20,
          cuando: a('2026-02-10'),
          metodo: 'OTHER',
          mas: { tenderCommissionAmount: 30, fundsFlow: 'AVOQADO_PROCESSED', feeAmount: 9 },
        },
        { importe: -50, cuando: a('2026-02-11') },
      ],
      fiada: true,
    })
    const febrero = () => resumen(v, MEXICO, FEBRERO, { reportType: 'days', groupBy: 'paymentMethod' })
    const antes = await febrero()
    expect(antes.summary).toMatchObject({ workOrderPayments: 270, tenderCommissions: 0, platformFees: 0, totalCollected: 0 })

    await mover(cuenta, 750, a(MIERCOLES), { method: 'OTHER', tenderCommissionAmount: 75 })
    await cerrar(cuenta.id, a(MIERCOLES), { remainingBalance: 0 })
    expect(await febrero()).toEqual(antes)
    await comprobar(v, {
      '2026-02-10': { abonos: 320, abonosNumero: 1 },
      '2026-02-11': { abonos: -50, abonosDevueltos: 50 },
      [MIERCOLES]: { ventas: 1000, comisiones: 9, deTerceros: 105, yaRecibido: 250, neto: 636, numeroDeVentas: 1, cobros: 1 },
    })
  })

  it('el día es el de su sucursal: el mismo instante es martes en Tijuana y miércoles en Cancún', async () => {
    const abono = new Date(`${MIERCOLES}T10:30:00.000Z`) // 2:30 en Tijuana, 5:30 en Cancún
    const liquidado = new Date(`${MIERCOLES}T20:00:00.000Z`)
    const cuenta = {
      total: 1000,
      abonos: [
        { importe: 300, cuando: abono },
        { importe: 700, cuando: liquidado },
      ],
      pagadaEn: liquidado,
    }
    const [tijuana, cancun] = [await sucursal('America/Tijuana'), await sucursal('America/Cancun')]
    await encargo(tijuana, cuenta)
    await encargo(cancun, cuenta)
    await comprobar(
      tijuana,
      {
        [MARTES]: { abonos: 300, abonosNumero: 1 },
        [MIERCOLES]: { ventas: 1000, yaRecibido: 300, neto: 700, numeroDeVentas: 1, cobros: 1 },
      },
      'America/Tijuana',
    )
    await comprobar(cancun, { [MIERCOLES]: { ventas: 1000, neto: 1000, numeroDeVentas: 1, cobros: 2 } }, 'America/Cancun')
  })

  it('por sucursal: una sola lectura para todas, cada una lo suyo, también la que vendió sin cobrar nada ese día', async () => {
    const [una, perdonada, sinNada] = [await sucursal(), await sucursal(), await sucursal()]
    await encargo(una, { total: 1000, abonos: [{ importe: 300, propina: 20, cuando: a(MIERCOLES) }] })
    const { id } = await encargo(perdonada, { total: 1000, abonos: [{ importe: 400, cuando: a(LUNES) }], fiada: true })
    await cerrar(id, a(MIERCOLES), { discountAmount: 600, total: 400, remainingBalance: 0 })

    const db = { $queryRawUnsafe: jest.fn((...args: Parameters<typeof prisma.$queryRawUnsafe>) => prisma.$queryRawUnsafe(...args)) }
    const rango = [inicioDelDiaDeNegocio(MIERCOLES, MEXICO), finDelDiaDeNegocio(MIERCOLES, MEXICO)] as const
    const r = await encargosDelPeriodo([una, perdonada, sinNada], MEXICO, ...rango, db as never)
    expect(db.$queryRawUnsafe).toHaveBeenCalledTimes(1)
    const nada = { ventas: 0, numero: 0, devueltoDeVentas: 0, devolucionesDeVentas: 0, abonos: 0, abonosNumero: 0, abonosDevueltos: 0 }
    expect(Object.fromEntries(r)).toEqual({
      [una]: { ...nada, abonos: 320, abonosNumero: 1 },
      [perdonada]: { ...nada, ventas: 400, numero: 1 },
      [sinNada]: nada,
    })
    expect(await encargosDelPeriodo([], MEXICO, ...rango)).toEqual(new Map())
  })

  it('sin encargos no cambia nada; y con un método elegido, un abono es un cobro como cualquiera', async () => {
    const v = await sucursal()
    const { summary } = await resumen(v, MEXICO, MARZO)
    expect(summary).toMatchObject({
      workOrderPayments: 0,
      workOrderPaymentsCount: 0,
      workOrderPaymentsRefunded: 0,
      workOrderPaymentsApplied: 0,
    })
    expect((await resumen(v, MEXICO, MARZO, { includePrepaid: false })).summary).not.toHaveProperty('workOrderPayments')

    await encargo(v, { total: 1000, abonos: [{ importe: 300, propina: 20, cuando: a(LUNES) }] })
    const { summary: enEfectivo } = await resumen(v, MEXICO, MARZO, { paymentMethod: 'CASH' })
    expect(enEfectivo).toMatchObject({ chargedAmount: 320, totalCollected: 320, tips: 20, transactionCount: 1 })
    expect(Object.keys(enEfectivo).filter(k => k.startsWith('workOrder'))).toEqual([])
  })

  it('el mismo día que se devuelve una venta normal, un abono que entra y sale no le quita ni le pone nada', async () => {
    const v = await sucursal()
    const venta = await prisma.order.create({
      data: {
        venueId: v,
        orderNumber: 'V-500',
        subtotal: 500,
        taxAmount: 0,
        total: 500,
        paidAmount: 500,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: a(LUNES),
        items: { create: { quantity: 1, unitPrice: 500, taxAmount: 0, total: 500 } },
      },
    })
    await mover(venta, 500, a(LUNES))
    await mover(venta, -50, a(LUNES))
    const delLunes = () => resumen(v, MEXICO, [LUNES, LUNES], { reportType: 'hours' })
    const antes = await delLunes()
    expect(antes.summary).toMatchObject({ netSales: 450, refunds: 50, refundCount: 1, totalCollected: 450 })

    await encargo(v, {
      total: 1000,
      abonos: [
        { importe: 300, cuando: a(LUNES) },
        { importe: -100, cuando: a(LUNES, '13:00:00.000') },
      ],
    })
    const abonos = { workOrderPayments: 200, workOrderPaymentsCount: 1, workOrderPaymentsRefunded: 100 }
    expect(await delLunes()).toEqual({ ...antes, summary: { ...antes.summary, ...abonos } })
  })

  it('los detectores de anticipos de citas no toman un abono por un anticipo', async () => {
    const v = await sucursal()
    conCasos.push(v)
    const medio = await ensureReservationPrepaymentTender(prisma, v)
    /** Una cita que ya llegó con $500 pagados en línea, y su cuenta: con o sin encargo, y con lo que se le aplicó del anticipo. */
    const cuentaDeCita = async (deEncargo: boolean, aplicado: number) => {
      const ahora = new Date()
      const ayer = new Date(+ahora - 24 * 60 * 60_000)
      const { id } = await encargo(v, { total: 1000, abonos: [{ importe: 300, cuando: ayer }] })
      const cita = await prisma.reservation.create({
        data: {
          venueId: v,
          confirmationCode: `ITEST-${id}`,
          startsAt: ahora,
          endsAt: ahora,
          blockedEndsAt: ahora,
          duration: 60,
          status: 'CHECKED_IN',
          depositAmount: 500,
          depositStatus: 'PAID',
          depositPaidAt: ahora,
        },
      })
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
        await tx.order.update({ where: { id }, data: { reservationId: cita.id, ...(deEncargo ? {} : { workOrderId: null }) } })
      })
      if (aplicado)
        await mover({ id, venueId: v }, aplicado, ahora, {
          method: 'OTHER',
          fundsFlow: 'EXTERNAL_RECORDED',
          tenderTypeId: medio.id,
          tenderRevision: medio.revision,
          tenderLabel: 'Pagado en línea',
        })
      return id
    }
    const cuentas = {
      sinAplicar: [await cuentaDeCita(false, 0), await cuentaDeCita(true, 0)],
      sobrantes: [await cuentaDeCita(false, 200), await cuentaDeCita(true, 200)],
    }
    await abrirCasosDeAnticiposSinAplicar()
    await abrirCasosDeAnticiposSinRespuesta()
    const caso = async (category: string, key: string) =>
      prisma.moneyAnomaly.findMany({ where: { category, stripeEventId: key }, select: { amount: true, observedState: true } })
    for (const id of cuentas.sinAplicar)
      expect(await caso(CATEGORIA_ANTICIPO_SIN_APLICAR, llaveDeAnticipoSinAplicar(id))).toMatchObject([
        { amount: expect.anything(), observedState: { deposito: '500.00', pagadoEnCaja: '300.00', anticipoAplicado: '0.00' } },
      ])
    for (const id of cuentas.sobrantes)
      expect(await caso(CATEGORIA_SOBRANTE_DEL_ANTICIPO, llaveDeSobranteDelAnticipo(id))).toMatchObject([
        { observedState: { deposito: '500.00', anticipoAplicado: '200.00' } },
      ])
  })
})
