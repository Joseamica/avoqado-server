import { randomUUID } from 'crypto'
import { Prisma, type PaymentMethod } from '@prisma/client'
import { datosDelResumen } from '@/jobs/nightly-sales-summary.job'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { getBasicMetricsData, getVentasDelInicio } from '@/services/dashboard/generalStats.dashboard.service'
import { getIndicadoresDelTablero } from '@/services/dashboard/indicadoresDelTablero.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { getOrders } from '@/services/dashboard/order.dashboard.service'
import { getOrdersSummary } from '@/services/dashboard/orderSummary.dashboard.service'
import { getPayLaterAgingReport } from '@/services/dashboard/reports.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'
import { paginaDelContador } from '@/services/fiscal/archivoDelContador.service'
import { emitirGlobalesPendientes } from '@/services/fiscal/cfdiGlobal.service'
import { formaDeLaLlave } from '@/services/fiscal/exclusionGlobal'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { getIvaCashflow } from '@/services/fiscal/ivaFlujo.service'
import { closeSession, getHistory, openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { abrirCuentaEnTx, saldoDelEncargo } from '@/services/workOrders/cuenta'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import { entregar, perdonar } from '@/services/workOrders/entregar.service'
import type { TasaDeEncargo } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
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
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// El PAC siempre es un doble.
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(300_000)

/** Lejos de la Ciudad de México: a las 3:30 de aquí, allá ya empezó el siguiente día de negocio. Sin cambio de horario en estos meses. */
const ZONA = 'America/Tijuana'
const DESFASE = '-08:00'
const FONDO = 1000

/** `encargo`: trabajo a la medida, por lo acordado. Sin él, una venta de mostrador: se paga en el momento, menos la fiada. */
const CUENTAS: Record<string, { total: number; iva: TasaDeEncargo; encargo?: true }> = {
  collar: { total: 116, iva: 'IVA_16' },
  libro: { total: 50, iva: 'IVA_0' },
  aretes: { total: 58, iva: 'IVA_16' },
  pulsera: { total: 232, iva: 'IVA_16' },
  dije: { total: 174, iva: 'IVA_16' },
  broche: { total: 348, iva: 'IVA_16' },
  fiada: { total: 145, iva: 'IVA_16' },
  abierto: { total: 2320, iva: 'IVA_16', encargo: true },
  mismoDia: { total: 1080, iva: 'IVA_8', encargo: true },
  dosMeses: { total: 1392, iva: 'IVA_16', encargo: true },
  debiendo: { total: 1000, iva: 'EXENTO', encargo: true },
  perdonado: { total: 870, iva: 'IVA_16', encargo: true },
  cancelado: { total: 2088, iva: 'IVA_16', encargo: true },
  retenido: { total: 1740, iva: 'IVA_16', encargo: true },
  terminal: { total: 1160, iva: 'IVA_16', encargo: true },
}

type Hecho = {
  /** El día de negocio, que corta a las 4:00: escrito a mano, no calculado. */
  dia: string
  /** El reloj de la sucursal. */
  hora: string
  cuenta: string
  /** Lo que entró, sin propina. Negativo: se le regresó al cliente. */
  importe?: number
  propina?: number
  forma?: PaymentMethod
  quien?: 'ana' | 'beto'
  por?: 'panel' | 'terminal' | 'pos'
  /** Lo que se hace sin cobrar. */
  hace?: 'fiar' | 'entregar debiendo' | 'perdonar' | 'cancelar' | 'cancelar quedándose con una parte'
  /** Con esto quedó pagada completa: es venta de este día, por este total. */
  venta?: number
}

/** Qué pasó cada día. Todo lo que esta prueba espera sale de aquí. */
// prettier-ignore
const QUE_PASO: Hecho[] = [
  { dia: '2026-01-05', hora: '2026-01-05 10:00', cuenta: 'collar',    importe: 116,  forma: 'CASH',          quien: 'ana',  por: 'pos',      venta: 116 },
  { dia: '2026-01-05', hora: '2026-01-05 12:00', cuenta: 'abierto',   importe: 580,  forma: 'CASH',          quien: 'ana',  por: 'panel',    propina: 15 },
  { dia: '2026-01-06', hora: '2026-01-06 11:00', cuenta: 'mismoDia',  importe: 540,  forma: 'CREDIT_CARD',   quien: 'beto', por: 'panel',    propina: 20 },
  { dia: '2026-01-06', hora: '2026-01-06 13:00', cuenta: 'libro',     importe: 50,   forma: 'CREDIT_CARD',   quien: 'beto', por: 'panel',    venta: 50 },
  { dia: '2026-01-06', hora: '2026-01-06 18:00', cuenta: 'mismoDia',  importe: 540,  forma: 'CASH',          quien: 'ana',  por: 'pos',      propina: 10, venta: 1080 },
  { dia: '2026-01-14', hora: '2026-01-14 20:00', cuenta: 'aretes',    importe: 58,   forma: 'CASH',          quien: 'beto', por: 'pos',      propina: 5,  venta: 58 },
  { dia: '2026-01-14', hora: '2026-01-15 01:00', cuenta: 'dosMeses',  importe: 464,  forma: 'BANK_TRANSFER', quien: 'beto', por: 'panel' },
  { dia: '2026-01-20', hora: '2026-01-20 12:00', cuenta: 'debiendo',  importe: 400,  forma: 'CASH',          quien: 'ana',  por: 'pos' },
  { dia: '2026-01-21', hora: '2026-01-21 12:00', cuenta: 'debiendo',  hace: 'entregar debiendo' },
  { dia: '2026-01-21', hora: '2026-01-21 14:00', cuenta: 'fiada',     hace: 'fiar' },
  { dia: '2026-01-21', hora: '2026-01-21 16:00', cuenta: 'pulsera',   importe: 232,  forma: 'BANK_TRANSFER', quien: 'ana',  por: 'panel',    venta: 232 },
  { dia: '2026-01-22', hora: '2026-01-22 11:00', cuenta: 'perdonado', importe: 200,  forma: 'CASH',          quien: 'beto', por: 'panel' },
  { dia: '2026-01-22', hora: '2026-01-22 12:00', cuenta: 'cancelado', importe: 696,  forma: 'CASH',          quien: 'ana',  por: 'pos' },
  { dia: '2026-01-28', hora: '2026-01-28 12:00', cuenta: 'retenido',  importe: 580,  forma: 'BANK_TRANSFER', quien: 'ana',  por: 'panel' },
  { dia: '2026-01-30', hora: '2026-01-30 12:00', cuenta: 'terminal',  importe: 348,  forma: 'CREDIT_CARD',   quien: 'beto', por: 'terminal', propina: 35 },
  { dia: '2026-01-31', hora: '2026-01-31 12:00', cuenta: 'dije',      importe: 174,  forma: 'CASH',          quien: 'ana',  por: 'pos',      venta: 174 },
  { dia: '2026-01-31', hora: '2026-02-01 03:30', cuenta: 'terminal',  importe: 812,  forma: 'CREDIT_CARD',   quien: 'ana',  por: 'terminal', propina: 80, venta: 1160 },

  { dia: '2026-02-05', hora: '2026-02-05 11:00', cuenta: 'retenido',  importe: -348, forma: 'BANK_TRANSFER', quien: 'ana' },
  { dia: '2026-02-05', hora: '2026-02-05 11:05', cuenta: 'retenido',  hace: 'cancelar quedándose con una parte', venta: 232 },
  { dia: '2026-02-10', hora: '2026-02-10 12:00', cuenta: 'dosMeses',  importe: 928,  forma: 'CREDIT_CARD',   quien: 'ana',  por: 'terminal', propina: 90, venta: 1392 },
  // Abonó en el mismo turno en que se le perdonó: ese abono tampoco lo vuelve venta de ese turno.
  { dia: '2026-02-10', hora: '2026-02-10 16:00', cuenta: 'perdonado', importe: 90,   forma: 'CASH',          quien: 'beto', por: 'panel' },
  { dia: '2026-02-10', hora: '2026-02-10 17:00', cuenta: 'perdonado', hace: 'perdonar', venta: 290 },
  { dia: '2026-02-12', hora: '2026-02-12 12:00', cuenta: 'cancelado', importe: -696, forma: 'CASH',          quien: 'beto' },
  { dia: '2026-02-12', hora: '2026-02-12 12:05', cuenta: 'cancelado', hace: 'cancelar' },
  { dia: '2026-02-20', hora: '2026-02-20 12:00', cuenta: 'debiendo',  importe: 200,  forma: 'CASH',          quien: 'beto', por: 'pos' },
  { dia: '2026-02-27', hora: '2026-02-27 12:00', cuenta: 'broche',    importe: 348,  forma: 'CREDIT_CARD',   quien: 'beto', por: 'terminal', propina: 30, venta: 348 },
]
const DIAS = [...new Set(QUE_PASO.map(h => h.dia))]
const ENERO = DIAS.filter(d => d.startsWith('2026-01'))
const FEBRERO = DIAS.filter(d => d.startsWith('2026-02'))
/** Del lunes 5 al domingo 11 de enero. */
const SEMANA = ['2026-01-05', '2026-01-06']

/**
 * Las facturas globales de cada mes, una por forma de pago del SAT: cada venta entera en la forma con la que se pagó más, aunque sus abonos
 * entraran otro mes o de otra forma. Escritas a mano. El mes es de calendario: la que se pagó el 1 de febrero a las 3:30 es de febrero.
 */
const GLOBALES = {
  '2026-01': { '01': { collar: 116, aretes: 58, dije: 174 }, '03': { pulsera: 232 }, '04': { libro: 50 } },
  '2026-02': { '01': { perdonado: 290 }, '03': { retenido: 232 }, '04': { terminal: 1160, dosMeses: 1392, broche: 348 } },
}
type Mes = keyof typeof GLOBALES
/** La de 8 % no cabe en la global de Avoqado: se queda para el contador. */
const SIN_GLOBAL: Record<Mes, Record<string, number>> = { '2026-01': { mismoDia: 1080 }, '2026-02': {} }

const suma = <T>(filas: T[], cuanto: (fila: T) => number | undefined) =>
  Math.round(filas.reduce((t, f) => t + (cuanto(f) ?? 0), 0) * 100) / 100
const diaDeVenta = (cuenta: string) => QUE_PASO.find(h => h.cuenta === cuenta && h.venta)?.dia
const propinaDe = (cuenta: string) =>
  suma(
    QUE_PASO.filter(h => h.cuenta === cuenta),
    h => h.propina,
  )
/** Entró un día de negocio antes de que fuera venta (o nunca lo fue). */
const esAbono = ({ cuenta, dia, importe }: Hecho) => Boolean(importe && CUENTAS[cuenta].encargo && !(diaDeVenta(cuenta)! <= dia))

/** El IVA de lo que entró esos días DE CALENDARIO, en centavos: lo fiscal no corta a las 4:00. */
const ivaDe = (cuando: (fecha: string) => boolean) => {
  const de = (iva: TasaDeEncargo, parte: number) =>
    suma(
      QUE_PASO.filter(h => CUENTAS[h.cuenta].iva === iva && cuando(h.hora.slice(0, 10))),
      h => Math.round((h.importe ?? 0) * 100 * parte),
    )
  return { al16: de('IVA_16', 16 / 116), al8: de('IVA_8', 8 / 108), tasa0: de('IVA_0', 1), exento: de('EXENTO', 1) }
}

/** Lo que dice la tabla de unos días: el dinero y las ventas, como tienen que salir en el Resumen, en Inicio y en la lista de Ventas. */
const segunLaTabla = (dias: string[]) => {
  const hechos = QUE_PASO.filter(h => dias.includes(h.dia))
  const ventas = hechos.filter(h => h.venta)
  const abonos = hechos.filter(esAbono)
  const total = suma(ventas, h => h.venta)
  const antes = (h: Hecho) => QUE_PASO.filter(o => o.cuenta === h.cuenta && o.dia < h.dia)
  const yaRecibido = suma(ventas, h => suma(antes(h), o => o.importe))
  const propinas = suma(hechos, h => h.propina)
  const propinasDeAbonos = suma(abonos, h => h.propina)
  // Una venta normal fiada sale en su día desde que se hace, aunque nadie la pague. Un encargo fiado, hasta que se paga.
  const fiadas = hechos.filter(h => h.hace === 'fiar')
  const totalFiado = suma(fiadas, h => CUENTAS[h.cuenta].total)
  const enLista = [...ventas, ...fiadas]
  const movido = (suyos: Hecho[]) => suma(suyos, h => (h.importe ?? 0) + (h.propina ?? 0))
  return {
    entro: movido(hechos),
    // «A qué cuenta se cobró» es dinero: cada abono, el día en que entró.
    aQueCuenta: { efectivo: movido(hechos.filter(h => h.forma === 'CASH')), total: movido(hechos) },
    resumen: {
      abonos: suma(abonos, h => h.importe) + propinasDeAbonos,
      ventas: total,
      propinas: propinas - propinasDeAbonos,
      yaRecibido,
      neto: total + propinas - propinasDeAbonos - yaRecibido,
      numeroDeVentas: ventas.length,
      // «Saldo perdonado» sale como descuento, el día en que se perdonó.
      descuentos: suma(
        hechos.filter(h => h.hace === 'perdonar'),
        h => CUENTAS[h.cuenta].total - h.venta!,
      ),
      // Lo que debe un encargo no sale aquí, ni entregado debiendo.
      sinCobrar: { importe: totalFiado, cuentas: fiadas.length },
    },
    // Inicio enseña lo cobrado sin restar devoluciones: así es con cualquier venta. «Venta media» y las barras son de ventas.
    inicio: {
      cobrado: suma(hechos, h => Math.max(h.importe ?? 0, 0)),
      propinas,
      ventas: ventas.length,
      ordenes: ventas.length,
      importeDeVentas: total,
      ventaMedia: ventas.length && total / ventas.length,
      // Del domingo al sábado, por el día de negocio de la venta.
      barras: [0, 1, 2, 3, 4, 5, 6].map(d =>
        suma(
          ventas.filter(h => new Date(h.dia).getUTCDay() === d),
          h => h.venta,
        ),
      ),
    },
    todosMisNegocios: {
      cobrado: suma(hechos, h => Math.max(h.importe ?? 0, 0)),
      ventas: ventas.length,
      ventaMedia: ventas.length && Math.round((total / ventas.length) * 100) / 100,
    },
    // Cada venta con toda su propina, también la que se dejó con un abono: el total de una cuenta la incluye, sea de encargo o no.
    listaDeVentas: Object.fromEntries(
      enLista.map(h => [h.cuenta, { venta: h.venta ?? CUENTAS[h.cuenta].total, propina: propinaDe(h.cuenta) }]),
    ),
    renglonesDeLaLista: enLista.length,
    resumenDeLaLista: { numero: enLista.length, venta: total + totalFiado, propina: suma(ventas, h => propinaDe(h.cuenta)) },
  }
}

/** El correo de la mañana siguiente: lo vendido ese día y, aparte, lo cobrado. */
const correoSegunLaTabla = (dia: string) => {
  const { ventas, neto, numeroDeVentas } = segunLaTabla([dia]).resumen
  const encargos = suma(
    QUE_PASO.filter(h => h.dia === dia && CUENTAS[h.cuenta].encargo),
    h => h.venta,
  )
  const desglose = { encargos, lasDemas: ventas - encargos }
  return { ventas, neto, numeroDeVentas, categorias: desglose, origenes: desglose }
}

/** «Cierre del día» del POS, en centavos: el dinero es todo lo que entró y salió; el promedio, sólo de las ventas, con su propina de ese día. */
const cierreSegunLaTabla = (hechos: Hecho[]) => {
  const movido = (suyos: Hecho[]) => suma(suyos, h => ((h.importe ?? 0) + (h.propina ?? 0)) * 100)
  const ventas = hechos.filter(h => h.venta)
  const deLasVentas = suma(hechos, h => ((h.venta ?? 0) + (esAbono(h) ? 0 : (h.propina ?? 0))) * 100)
  const formas = [...new Set(hechos.flatMap(h => h.forma ?? []))]
  return {
    totalCents: movido(hechos),
    tipsCents: suma(hechos, h => (h.propina ?? 0) * 100),
    transactionCount: hechos.filter(h => h.importe).length,
    averageTicketCents: ventas.length && Math.round(deLasVentas / ventas.length),
    tenders: Object.fromEntries(formas.map(f => [f, movido(hechos.filter(h => h.forma === f))])),
  }
}

describe('Encargos: dos meses de una sucursal, de punta a punta', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let v = ''
  const personas = { ana: '', beto: '' }
  /** De cada cuenta ya abierta: su id, su folio y, si es encargo, el suyo. */
  const abiertas = new Map<string, { id: string; folio: string; encargo?: string }>()
  const nombreDe = (folio: string) => [...abiertas].find(([, c]) => c.folio === folio)?.[0] ?? folio

  // ── Cómo se hace cada cosa: por los servicios de verdad ──────────────────────────────────────────────────────────────────────────────

  const abrir = async (cuenta: string, staffId: string) => {
    const { total, iva, encargo } = CUENTAS[cuenta]
    if (encargo) {
      const lines = [{ concept: 'Trabajo', quantity: 1, unitPrice: total }]
      const draft = borrador({ ivaTratamiento: iva, pieces: [pieza({ lines })] })
      const { id } = await crearEncargo(v, alta(await cliente(v), { draft }), { staffId, verCostos: false, verLiga: false })
      await aprobar(id)
      const orden = await conEncargo(v, id, { conCuenta: true }, abrirCuentaEnTx)
      return { id: orden.id, folio: orden.orderNumber, encargo: id }
    }
    const orden = await prisma.order.create({
      data: {
        venueId: v,
        orderNumber: cuenta,
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: total,
        taxAmount: 0,
        total,
        remainingBalance: total,
        servedById: staffId,
        items: { create: { productName: cuenta, quantity: 1, unitPrice: total, taxAmount: 0, total, ivaTratamiento: iva } },
      },
    })
    return { id: orden.id, folio: orden.orderNumber }
  }

  const puede = { verCostos: false, verLiga: false, cobrar: true, sacarEfectivo: true, fiar: true, devolver: true }

  const cobrar = {
    panel: async (orderId: string, staffId: string, { cuenta, importe, propina = 0, forma }: Hecho) => {
      const { encargo } = abiertas.get(cuenta)!
      const actor = { ...puede, staffId }
      if (encargo && !propina) {
        const expectedRemaining = new Prisma.Decimal((await fichaDe(v, encargo, actor)).money!.remaining)
        const abono = { moneyKey: randomUUID(), amount: new Prisma.Decimal(importe!), method: forma!, expectedRemaining }
        return abonar(v, encargo, abono as Parameters<typeof abonar>[2], actor)
      }
      // «Anotar abono» no lleva propina: con ella se anota desde la ficha de la venta.
      return createManualPayment(v, staffId, {
        orderId,
        amount: String(importe),
        tipAmount: String(propina),
        taxAmount: '0',
        discountAmount: '0',
        method: forma!,
        source: 'OTHER',
      })
    },
    pos: (orderId: string, staffId: string, { importe, propina = 0 }: Hecho) =>
      payCashOrder(v, orderId, { amount: importe! * 100, tip: propina * 100, staffId, idempotencyKey: randomUUID() }),
    terminal: (orderId: string, staffId: string, { importe, propina = 0 }: Hecho) =>
      recordOrderPayment(
        v,
        orderId,
        {
          venueId: v,
          amount: importe! * 100,
          tip: propina * 100,
          status: 'COMPLETED',
          method: 'CREDIT_CARD',
          source: 'TPV',
          splitType: 'FULLPAYMENT',
          staffId,
          authorizationNumber: '123456',
          referenceNumber: randomUUID(),
          idempotencyKey: randomUUID(),
          paidProductsId: [],
          currency: 'MXN',
          isInternational: false,
        } as unknown as Parameters<typeof recordOrderPayment>[2],
        staffId,
      ),
  }

  /** Entrega debiendo, perdona todo lo que falta o cancela quedándose con lo recibido, como lo enseña su ficha. */
  const desdeSuFicha = async (cuenta: string, hace: 'entregar debiendo' | 'perdonar' | 'cancelar') => {
    const actor = { ...puede, staffId: personas.ana }
    const id = abiertas.get(cuenta)!.encargo!
    const { version: expectedVersion, money } = await fichaDe(v, id, actor)
    const falta = new Prisma.Decimal(money!.remaining)
    if (hace === 'cancelar')
      return cancelar(v, id, { expectedVersion, reason: 'Ya no lo quiso', keep: new Prisma.Decimal(money!.received) }, actor)
    return hace === 'perdonar'
      ? perdonar(v, id, { expectedVersion, amount: falta, reason: 'Cliente de siempre' }, actor)
      : entregar(v, id, { expectedVersion, expectedRemaining: falta, dueOn: '2099-03-01' }, actor)
  }

  /** Lo que no cobra. */
  const cerrarSinCobrar: Record<NonNullable<Hecho['hace']>, (id: string, h: Hecho) => Promise<unknown>> = {
    // La venta normal que el POS manda a «Pagar después».
    fiar: async id => {
      const customerId = await cliente(v)
      const suCliente = { customerId, orderCustomers: { create: { customerId, isPrimary: true } } }
      return prisma.order.update({ where: { id }, data: { payLater: true, status: 'CONFIRMED', ...suCliente } })
    },
    'entregar debiendo': (_id, { cuenta }) => desdeSuFicha(cuenta, 'entregar debiendo'),
    perdonar: (_id, { cuenta }) => desdeSuFicha(cuenta, 'perdonar'),
    'cancelar quedándose con una parte': (_id, { cuenta }) => desdeSuFicha(cuenta, 'cancelar'),
    cancelar: (_id, { cuenta }) => desdeSuFicha(cuenta, 'cancelar'),
  }

  const hacer = async (h: Hecho) => {
    const staffId = personas[h.quien ?? 'ana']
    if (!abiertas.has(h.cuenta)) abiertas.set(h.cuenta, await abrir(h.cuenta, staffId))
    const { id } = abiertas.get(h.cuenta)!
    if (h.hace) return cerrarSinCobrar[h.hace](id, h)
    if (h.importe! > 0) return cobrar[h.por!](id, staffId, h)
    const actor = { ...puede, staffId }
    const { encargo } = abiertas.get(h.cuenta)!
    const [abono] = (await fichaDe(v, encargo!, actor)).money!.movements
    const pedido = { moneyKey: randomUUID(), seenRefundable: new Prisma.Decimal(abono.refundable), amount: new Prisma.Decimal(-h.importe!) }
    return regresarDinero(v, encargo!, abono.id, { ...pedido, how: h.forma as 'CASH' | 'BANK_TRANSFER' }, actor)
  }

  // ── Lo que enseña cada pantalla ──────────────────────────────────────────────────────────────────────────────────────────────────────

  const rango = (dias: [string, string]) => {
    const [desde, ultimo] = dias.map(d => new Date(`${d}T04:00:00.000${DESFASE}`))
    return [desde, new Date(+ultimo + 24 * 60 * 60_000 - 1)] as const
  }
  const comoSucursal = () => {
    const nombres = { name: 'Sucursal', slug: 'sucursal', organizationId: 'negocio', organizationName: 'Negocio' }
    return { id: v, ...nombres, timezone: ZONA, currency: 'MXN', status: 'ACTIVE' as const }
  }
  /** De 4:00 a 4:00 o, en las apps que no mandan la marca, de medianoche a medianoche. */
  const cierreDelDia = async (fecha: string, diaDeNegocio: boolean) => {
    const { sales } = await getEndOfDaySummary(v, new Date(`${fecha}T12:00:00${DESFASE}`), false, diaDeNegocio)
    return { ...sales, tenders: Object.fromEntries(sales.tenders.map(t => [t.method, t.totalCents])) }
  }
  const pantallas = async (dias: [string, string]) => {
    const [desde, fin] = rango(dias)
    const [startDate, endDate] = [desde.toISOString(), fin.toISOString()]
    const { summary: s } = await getSalesSummary(v, { startDate, endDate, timezone: ZONA, diaDeNegocio: true, includePrepaid: true })
    const enInicio = { fromDate: startDate, toDate: endDate, responseMode: 'aggregated-v1' as const }
    const { summary, performanceByWeekday: barras } = await getBasicMetricsData(v, enInicio, { diaDeNegocio: true })
    const { ventas } = await getVentasDelInicio(v, enInicio)
    const { orderStats } = await getIndicadoresDelTablero(v, desde, fin, { conReservas: false })
    const periodo = { period: 'custom', from: dias[0], to: dias[1] } as const
    const { totals, accounts } = await armarPanel([comoSucursal()], periodo)
    const [{ current: juntos }] = totals
    const lista = await getOrders(v, 1, 100, { startDate, endDate }, { porCreacion: true })
    const { groups, total } = await getOrdersSummary(v, { startDate, endDate })
    return {
      entro: suma([s.workOrderPayments, s.totalCollected, s.platformFees, s.tenderCommissions], n => n),
      aQueCuenta: { efectivo: accounts!.cash, total: accounts!.total },
      resumen: {
        abonos: s.workOrderPayments,
        ventas: s.netSales,
        propinas: s.tips,
        yaRecibido: s.workOrderPaymentsApplied,
        neto: s.totalCollected,
        numeroDeVentas: s.orderCount,
        descuentos: s.discounts,
        sinCobrar: { importe: s.unpaidSales, cuentas: s.unpaidOrders },
      },
      inicio: {
        cobrado: summary.totalAmount,
        propinas: summary.totalTips,
        ventas: summary.salesCount,
        ordenes: orderStats.totalOrders,
        importeDeVentas: ventas?.netSales,
        ventaMedia: summary.salesCount && summary.salesAmount / summary.salesCount,
        barras,
      },
      todosMisNegocios: { cobrado: juntos!.collected, ventas: juntos!.salesCount, ventaMedia: juntos!.averageSale },
      listaDeVentas: Object.fromEntries(
        lista.data.map(o => [nombreDe(o.orderNumber), { venta: Number(o.total) - Number(o.tipAmount), propina: Number(o.tipAmount) }]),
      ),
      renglonesDeLaLista: lista.data.length,
      resumenDeLaLista: { numero: total, venta: suma(groups, g => g.total - g.tipAmount), propina: suma(groups, g => g.tipAmount) },
    }
  }

  const correo = async (dia: string) => {
    const aLasSiete = new Date(+new Date(`${dia}T07:00:00${DESFASE}`) + 24 * 60 * 60_000)
    const { metrics, categoryBreakdown, orderSources } = (await datosDelResumen(comoSucursal(), aLasSiete)).data
    const desglose = (filas: { nombre: string; netSales: number }[]) => ({
      encargos: suma(filas, f => (f.nombre === 'Encargos' ? f.netSales : 0)),
      lasDemas: suma(filas, f => (f.nombre === 'Encargos' ? 0 : f.netSales)),
    })
    return {
      ventas: metrics.netSales,
      neto: metrics.totalCollected,
      numeroDeVentas: metrics.orderCount,
      categorias: desglose(categoryBreakdown.map(c => ({ nombre: c.name, netSales: c.netSales }))),
      origenes: desglose(orderSources.map(o => ({ nombre: o.source, netSales: o.netSales }))),
    }
  }

  const ivaDelDia = async (fecha: string) => {
    const { taxByRate, tasa0BaseCents, exentoBaseCents } = (await getIncomeStatement(v, { from: fecha, to: fecha })).revenue
    return { al16: taxByRate['0.16'] ?? 0, al8: taxByRate['0.08'] ?? 0, tasa0: tasa0BaseCents, exento: exentoBaseCents }
  }
  const ivaDelMes = async (mes: string) => {
    const { ivaTrasladadoPorTasaCents: porTasa, tasa0BaseCents, exentoBaseCents } = await getIvaCashflow(v, mes)
    return { al16: porTasa['0.16'] ?? 0, al8: porTasa['0.08'] ?? 0, tasa0: tasa0BaseCents, exento: exentoBaseCents }
  }

  /** Un punto por peso. */
  const puntos = async () => {
    const encargos = await prisma.workOrder.findMany({
      where: { venueId: v },
      select: { id: true, customer: { select: { loyaltyPoints: true } } },
    })
    return Object.fromEntries(encargos.map(e => [[...abiertas].find(([, c]) => c.encargo === e.id)![0], e.customer.loyaltyPoints]))
  }

  const porCobrar = async () => ({
    puntos: await puntos(),
    enElPanel: (await getPayLaterAgingReport(v)).summary.total_balance,
    enLaTerminal: suma((await cuentasPorCobrar(v, {})).cuentas, c => c.saldoCents / 100),
    encargos: Object.fromEntries(
      await Promise.all(
        [...abiertas].flatMap(([cuenta, { encargo }]) =>
          encargo ? [saldoDelEncargo(prisma, { id: encargo, venueId: v }).then(({ falta }) => [cuenta, falta.toNumber()])] : [],
        ),
      ),
    ),
  })

  const guardado = async (id: string) => {
    const { totalSales, totalTips, totalOrders } = await prisma.shift.findUniqueOrThrow({ where: { id } })
    return { dinero: Number(totalSales), propinas: Number(totalTips), ventas: totalOrders }
  }
  const turno = async (id: string) => {
    const detalle = await getShiftById(v, id)
    return {
      guardado: await guardado(id),
      detalle: { dinero: detalle.totalSales, propinas: detalle.totalTips, ventas: detalle.totalOrders },
      cuentas: detalle.orders.map((o: any) => nombreDe(o.orderNumber)).sort(),
      formas: Object.fromEntries(detalle.paymentMethodBreakdown.map((f: any) => [f.method, { dinero: f.total, propinas: f.tips }])),
      personas: Object.fromEntries(
        detalle.staffBreakdown.map((p: any) => [
          p.staffId === personas.ana ? 'ana' : 'beto',
          { dinero: p.sales, propinas: p.tips, ventas: p.ordersCount },
        ]),
      ),
    }
  }

  const corte = async (id: string) => {
    const [sesion] = (await getHistory(v, 1, 1, { sesionId: id })).sessions
    return { esperado: sesion.expectedAmount, diferencia: sesion.overShort }
  }

  let emisorId = ''
  const cuentaDe = (orderId: string) => [...abiertas].find(([, c]) => c.id === orderId)![0]
  /** Lo que se timbró de cada mes, por forma de pago. */
  const timbrado: Partial<Record<Mes, Record<string, Record<string, number>>>> = {}
  /** El job timbra el mes que acaba de cerrar, antes de que pase nada del siguiente. */
  const timbrar = async (mes: Mes, now: Date) => {
    const { resultados } = await emitirGlobalesPendientes({ emisorId, now, sandbox: true })
    timbrado[mes] = Object.fromEntries(
      resultados.flatMap(({ status, cfdi }) => {
        if (status === 'NOTHING_TO_INVOICE') return []
        expect(status).toBe('STAMPED')
        const { ordenes } = cfdi!.entrada as unknown as { ordenes: { orderId: string; paidCents: number }[] }
        return [[formaDeLaLlave(cfdi!.idempotencyKey), Object.fromEntries(ordenes.map(o => [cuentaDe(o.orderId), o.paidCents / 100]))]]
      }),
    )
  }

  /** De cada día: su caja y su turno. Lo que se lee después de cerrar no puede cambiar nunca; lo que se debe, sí. */
  const cerrados = new Map<string, { caja: string; turno: string }>()
  const elDia = async (dia: string) => {
    const fechas = [...new Set(QUE_PASO.filter(h => h.dia === dia).map(h => h.hora.slice(0, 10)))]
    const suyos = cerrados.get(dia)!
    return {
      ...(await pantallas([dia, dia])),
      correo: await correo(dia),
      caja: await corte(suyos.caja),
      turno: await turno(suyos.turno),
      cierre: await cierreDelDia(dia, true),
      cierrePorCalendario: await Promise.all(fechas.map(async f => [f, await cierreDelDia(f, false)])),
      iva: await Promise.all(fechas.map(async f => [f, await ivaDelDia(f)])),
    }
  }
  /** El turno de cada día justo antes de cerrarlo: lo que cada cobro le fue sumando. El cierre lo vuelve a contar y taparía un error. */
  const sinCerrar: Record<string, unknown> = {}
  /** Lo que se leyó al cierre de cada día y de cada mes, con lo que se sabía entonces. */
  const alCierre: Record<string, unknown> = {}
  const debian: Record<string, unknown> = {}

  beforeAll(async () => {
    v = await sucursal(ZONA)
    Object.assign(personas, { ana: await persona(v), beto: await persona(v) })
    // El IVA del mes es por RFC; con el efectivo declarado, para que entre todo lo cobrado.
    const rfc = `ENC${randomUUID().slice(0, 9).toUpperCase()}`
    await prisma.venue.update({ where: { id: v }, data: { rfc, seatCapExempt: true } })
    await prisma.loyaltyConfig.create({ data: { venueId: v, active: true, pointsPerDollar: 1, pointsPerVisit: 0 } })
    const emisor = { venueId: v, rfc, legalName: 'Prueba', regimenFiscal: '601', lugarExpedicion: '22000', includeCashInAccounting: true }
    const porForma = { globalPorFormaDePago: true, invoiceCashSales: true, includeOffTerminalSalesInGlobal: true }
    ;({ id: emisorId } = await prisma.fiscalEmisor.create({
      data: { ...emisor, ...porForma, csdStatus: 'ACTIVE', globalPeriodicity: 'MENSUAL' },
    }))
    jest.mocked(resolveFiscalProvider).mockReturnValue({
      name: 'facturapi',
      createGlobalInvoice: async () => {
        const [providerInvoiceId, uuid] = [randomUUID(), randomUUID()]
        return { providerInvoiceId, uuid, serie: 'G', folio: uuid.slice(0, 8), totalCents: 0, stampedAt: new Date(), status: 'valid' }
      },
      downloadXml: async () => Buffer.from('<Comprobante/>'),
      downloadPdf: async () => Buffer.from('%PDF'),
    } as unknown as ReturnType<typeof resolveFiscalProvider>)

    for (const dia of DIAS) {
      const hechos = QUE_PASO.filter(h => h.dia === dia)
      const hechas: { desde: Date; hora: string }[] = []
      const aLas = async <T>(hora: string, accion: () => Promise<T>) => {
        hechas.push({ desde: new Date(), hora })
        return accion()
      }
      const quien = { venueId: v, staffId: personas.ana, staffName: 'Persona Prueba' }
      const { id: caja } = await aLas(`${dia} 09:00`, () => openSession({ ...quien, startingAmount: FONDO, deviceName: 'Caja' }))
      for (const h of hechos) await aLas(h.hora, () => hacer(h))
      const { id: turno } = await prisma.shift.findFirstOrThrow({ where: { venueId: v, endTime: null } })
      sinCerrar[dia] = await guardado(turno)
      const contado =
        FONDO +
        suma(
          hechos.filter(h => h.forma === 'CASH'),
          h => h.importe! + (h.propina ?? 0),
        )
      const ultima = hechos[hechos.length - 1].hora
      await aLas(`${ultima.slice(0, -2)}50`, () => closeSession({ ...quien, actualAmount: contado }))
      await ponerSuHora(v, DESFASE, hechas)

      cerrados.set(dia, { caja, turno })
      alCierre[dia] = await elDia(dia)
      debian[dia] = await porCobrar()
      if (dia === ENERO[ENERO.length - 1]) {
        alCierre.enero = await pantallas(['2026-01-01', '2026-01-31'])
        await timbrar('2026-01', new Date(`2026-02-03T12:00:00${DESFASE}`))
      }
    }
    alCierre.febrero = await pantallas(['2026-02-01', '2026-02-28'])
    alCierre.semana = await pantallas(['2026-01-05', '2026-01-11'])
    await timbrar('2026-02', new Date(`2026-03-03T12:00:00${DESFASE}`))
  })
  afterAll(async () => {
    await prisma.cashDrawerEvent.deleteMany({ where: { venueId: v } })
    await limpiarNegocioDePrueba(v)
    await prisma.cfdi.deleteMany({ where: { venueId: v } })
    await prisma.cashDrawerSession.deleteMany({ where: { venueId: v } })
    await limpiar()
  })

  it.each(DIAS)('%s: cada pantalla dice lo que pasó ese día', dia => {
    const hechos = QUE_PASO.filter(h => h.dia === dia)
    const enEfectivo = suma(
      hechos.filter(h => h.forma === 'CASH'),
      h => h.importe! + (h.propina ?? 0),
    )
    // Una venta que se cierra sin cobrar (perdonada, o cancelada quedándose con una parte) no es de ningún turno.
    const enElTurno = (suyos: Hecho[]) => ({
      dinero: suma(suyos, h => h.importe),
      propinas: suma(suyos, h => h.propina),
      ventas: suyos.filter(h => h.venta && !h.hace).length,
    })
    const quienes = [...new Set(hechos.flatMap(h => h.quien ?? []))]
    const fechas = [...new Set(hechos.map(h => h.hora.slice(0, 10)))]
    const formas = [...new Set(hechos.flatMap(h => h.forma ?? []))]
    expect(sinCerrar[dia]).toEqual(enElTurno(hechos))
    expect(alCierre[dia]).toEqual({
      ...segunLaTabla([dia]),
      correo: correoSegunLaTabla(dia),
      caja: { esperado: FONDO + enEfectivo, diferencia: 0 },
      turno: {
        guardado: enElTurno(hechos),
        detalle: enElTurno(hechos),
        cuentas: hechos.flatMap(h => (h.venta && !h.hace ? h.cuenta : [])).sort(),
        formas: Object.fromEntries(
          formas.map(f => {
            const { dinero, propinas } = enElTurno(hechos.filter(h => h.forma === f))
            return [f, { dinero, propinas }]
          }),
        ),
        personas: Object.fromEntries(quienes.map(q => [q, enElTurno(hechos.filter(h => h.quien === q))])),
      },
      cierre: cierreSegunLaTabla(hechos),
      cierrePorCalendario: fechas.map(f => [f, cierreSegunLaTabla(QUE_PASO.filter(h => h.hora.startsWith(f)))]),
      iva: fechas.map(f => [f, ivaDe(fecha => fecha === f)]),
    })
  })

  it.each(DIAS)('%s: lo que se debe al cierre, y los puntos de lo que ya es venta', dia => {
    const hasta = (cuenta: string) => QUE_PASO.filter(h => h.cuenta === cuenta && h.dia <= dia)
    const falta = (cuenta: string) =>
      hasta(cuenta).some(h => h.venta || h.hace === 'cancelar') ? 0 : CUENTAS[cuenta].total - suma(hasta(cuenta), h => h.importe)
    const encargos = Object.keys(CUENTAS).filter(c => CUENTAS[c].encargo && hasta(c).length > 0)
    // En «Cuentas por cobrar» sólo sale lo entregado debiendo, sea de encargo o no; lo que está en el taller, no.
    const fiado = suma(
      Object.keys(CUENTAS).filter(c => hasta(c).some(h => h.hace === 'entregar debiendo' || h.hace === 'fiar')),
      falta,
    )
    // Cancelar con cargo no premia a nadie.
    const ganados = (cuenta: string) => suma(hasta(cuenta), h => (h.hace?.startsWith('cancelar') ? 0 : h.venta))
    expect(debian[dia]).toEqual({
      enElPanel: fiado,
      enLaTerminal: fiado,
      encargos: Object.fromEntries(encargos.map(c => [c, falta(c)])),
      puntos: Object.fromEntries(encargos.map(c => [c, ganados(c)])),
    })
  })

  it.each([
    ['enero', ENERO],
    ['febrero', FEBRERO],
    ['semana', SEMANA],
  ])('de un jalón, %s: lo de sus días, y abonos más neto es lo que entró', (mes, dias) => {
    expect(alCierre[mes]).toEqual(segunLaTabla(dias))
  })

  it('el IVA de cada mes es el de lo que entró en él, por calendario', async () => {
    expect(await ivaDelMes('2026-01')).toEqual(ivaDe(f => f.startsWith('2026-01')))
    expect(await ivaDelMes('2026-02')).toEqual(ivaDe(f => f.startsWith('2026-02')))
  })

  it.each(Object.keys(GLOBALES) as Mes[])('%s: una global por forma de pago, y el archivo del contador: cada venta una vez', async mes => {
    expect(timbrado[mes]).toEqual(GLOBALES[mes])

    const enGlobal = Object.assign({}, ...Object.values(GLOBALES[mes])) as Record<string, number>
    const { ventas, resumen } = await paginaDelContador({ venueId: v, emisorId, mes, now: new Date('2026-04-01T12:00:00Z') })
    expect(Object.fromEntries(ventas.map(x => [cuentaDe(x.orderId), [x.estado, x.cobradoCents / 100]]))).toEqual({
      ...Object.fromEntries(Object.entries(enGlobal).map(([c, n]) => [c, ['EN_GLOBAL', n]])),
      ...Object.fromEntries(Object.entries(SIN_GLOBAL[mes]).map(([c, n]) => [c, ['FALTA', n]])),
    })
    // Lo timbrado más lo que le queda al contador es lo que se vendió en el mes: ni un peso de más ni de menos.
    const vendido = suma(
      QUE_PASO.filter(h => h.hora.startsWith(mes)),
      h => h.venta,
    )
    expect(suma([...Object.values(enGlobal), ...Object.values(SIN_GLOBAL[mes])], n => n)).toBe(vendido)
    expect(suma(resumen, r => r.cobradoCents / 100)).toBe(vendido)
  })

  it('febrero no le cambia nada a enero: ni a un día, ni a su corte, ni a su turno, ni al mes', async () => {
    for (const dia of ENERO) expect({ dia, ahora: await elDia(dia) }).toEqual({ dia, ahora: alCierre[dia] })
    expect(await pantallas(['2026-01-01', '2026-01-31'])).toEqual(alCierre.enero)
  })
})
