import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { fetchOrdersForExport } from '@/services/dashboard/order.dashboard.service'
import { fetchPaymentsForExport } from '@/services/dashboard/payment.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getPayLaterAgingReport } from '@/services/dashboard/reports.dashboard.service'
import { closeSession, getHistory, openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { issueCfdiForOrder, NoFacturableError } from '@/services/fiscal/cfdi.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import * as listaDeLaTerminal from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import type { CandidatoDelVigilante } from '@/services/moneyCases/casosDelVigilante'
import { abonar, mandarALaTerminal, quitarDeLaTerminal } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { cambiarLoRecibidoAntes } from '@/services/workOrders/cambioDePrecio'
import type { Actor } from '@/services/workOrders/candado'
import { aprobarPorLiga, aprobarPorPersonal, cancelar, mandar } from '@/services/workOrders/cotizacion.service'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { deshacerEntrega, entregar, perdonar } from '@/services/workOrders/entregar.service'
import { marcarFacturadaPorFuera } from '@/services/workOrders/facturaPorFuera'
import { listarEncargos } from '@/services/workOrders/lista.service'
import { leerEncargoPublico } from '@/services/workOrders/publico.service'
import type { FichaVista, MovimientoVista } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { contenidoDeLasCerradas, loQueNoCuadra, segunLaBase } from '../../__helpers__/cuadreDeEncargos'
import { alta, borrador, escenarioDeEncargos, insiste, pieza } from '../../__helpers__/encargos'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
// El PAC es siempre un doble.
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

/** Para repetir una sola: `SECUENCIA=17`, con la semilla que dijo la que falló (`SEMILLA=…`, si no es ésta). */
const SEMILLA = Number(process.env.SEMILLA ?? 20270101)
/** Las que caben en 90 s en el CI, con otros tres procesos al lado. */
const CUANTAS = 200
const SECUENCIAS = Number(process.env.SECUENCIAS ?? CUANTAS)
const SOLO = process.env.SECUENCIA ? [Number(process.env.SECUENCIA)] : null
const PASOS_POR_SECUENCIA = Number(process.env.PASOS ?? 12)
/** Cuántas a la vez, cada una en su sucursal. */
const CARRILES = 4
jest.setTimeout(300_000)

/** Mulberry32: con la misma semilla salen siempre los mismos números. */
const azarDe = (semilla: number) => {
  let a = semilla >>> 0
  const numero = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const entre = (de: number, a: number) => de + Math.floor(numero() * (a - de + 1))
  return { entre, uno: <T>(de: readonly T[]): T => de[entre(0, de.length - 1)], si: (de100: number) => numero() * 100 < de100 }
}
type Azar = ReturnType<typeof azarDe>

const D = (centavos: number) => new Prisma.Decimal(centavos).dividedBy(100)
const c = (pesos: number) => Math.round(pesos * 100)
const MANANA = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)

/** Lo que debe decir el encargo, en centavos, según lo que contestó «sí» hasta ahora. */
type Dinero = { acordado: number; antes: number; recibido: number; perdonado: number; falta: number }
interface Paso {
  dice: string
  hace: () => Promise<unknown>
  /** Cuánto mueve si se hace. */
  cambia?: Partial<Dinero>
  /** `nunca`: tiene que negarse. `siempre`: tiene que aceptarse. Sin decirlo, cualquiera de las dos, pero sin dejar nada a medias. */
  espera?: 'nunca' | 'siempre'
  /** Un movimiento con llave: se puede repetir tal cual. */
  llave?: string
}
interface Mundo {
  v: string
  staffId: string
  /** La caja de la sucursal, si está abierta. */
  caja: string | null
}
interface Contexto {
  azar: Azar
  mundo: Mundo
  id: string
  token: string
  f: FichaVista
  debe: Dinero
  /** Cuántos movimientos tiene en la base, con sus devoluciones. */
  cobros: number
  /** Lo último que se movió con su llave. */
  ultimo: (Paso & { importe: number }) | null
  /** Cómo se veía la ficha antes de cada paso: las ventanas que alguien dejó abiertas. */
  viejas: FichaVista[]
}
const quien = ({ staffId }: Mundo): Actor => ({
  ...{ staffId, verCostos: false, verLiga: true },
  ...{ cobrar: true, sacarEfectivo: true, fiar: true, devolver: true, facturar: true },
})

/** Una parte de lo que hay: a veces todo, a veces la mitad, casi siempre otra. Nunca deja un solo centavo. */
const parte = ({ entre, si }: Azar, hay: number) => {
  const p = si(35) ? hay : si(20) ? Math.ceil(hay / 2) : entre(1, hay)
  return hay - p === 1 ? hay : p
}
const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total / 100 }] })] })
const entregado = ({ f }: Contexto) => f.status === 'DELIVERED'
const dia = (x: Contexto) => (entregado(x) ? { dueOn: MANANA } : {})
const cobros = (x: Contexto) => x.f.money!.movements.filter(m => m.kind === 'PAYMENT')
const abierta = (x: Contexto) => x.f.money!.accounts.find(a => a.state === 'OPEN')
const suCuenta = (x: Contexto, orderId: string) => x.f.money!.accounts.find(a => a.orderId === orderId)!
const conVersion = ({ f }: { f: FichaVista }) => ({ expectedVersion: f.version })

const abono = (
  x: Contexto,
  importe: number,
  faltaba: number,
  method: 'CASH' | 'BANK_TRANSFER' | 'CREDIT_CARD',
): Paso & { importe: number } => {
  const llave = randomUUID()
  return {
    dice: `abonar ${importe} ${method} (veía que faltaban ${faltaba})`,
    hace: () => abonar(x.mundo.v, x.id, { moneyKey: llave, amount: D(importe), method, expectedRemaining: D(faltaba) }, quien(x.mundo)),
    cambia: { recibido: importe, falta: -importe },
    llave,
    importe,
  }
}
/** Lo que sale primero es la venta; la propina, al final. Si su cuenta sigue abierta, se vuelve a deber. */
const regreso = (x: Contexto, m: MovimientoVista, importe: number, visto: number): Paso => {
  const quedaDeVenta = Math.max(0, c(m.refundable) - c(m.tip))
  const venta = Math.min(importe, quedaDeVenta)
  const how = m.refundWays.length ? x.azar.uno(m.refundWays as ('CASH' | 'BANK_TRANSFER' | 'SAME')[]) : 'SAME'
  const llave = randomUUID()
  return {
    dice: `regresar ${importe} de ${m.id} por ${how} (veía que quedaban ${visto})`,
    hace: () =>
      regresarDinero(
        x.mundo.v,
        x.id,
        m.id,
        { moneyKey: llave, seenRefundable: D(visto), amount: D(importe), how, ...dia(x) },
        quien(x.mundo),
      ),
    cambia: { recibido: -venta, falta: suCuenta(x, m.orderId).state === 'OPEN' ? venta : 0 },
    llave,
  }
}
const correccion = (x: Contexto, m: { id: string }, entro: number, deVerdad: number): Paso => {
  const llave = randomUUID()
  return {
    dice: `corregir ${m.id} de ${entro} a ${deVerdad}`,
    hace: () =>
      corregirAbono(x.mundo.v, x.id, m.id, { moneyKey: llave, seenAmount: D(entro), actualAmount: D(deVerdad), ...dia(x) }, quien(x.mundo)),
    cambia: { recibido: deVerdad - entro, falta: entro - deVerdad },
    llave,
  }
}
const cobraLaTerminal = ({ v, staffId }: Mundo, orderId: string, importe: number, propina: number, status: 'COMPLETED' | 'FAILED') => {
  const llave = randomUUID()
  return recordOrderPayment(
    v,
    orderId,
    {
      ...{ venueId: v, staffId, amount: importe, tip: propina, status, method: 'CREDIT_CARD', source: 'TPV', splitType: 'FULLPAYMENT' },
      ...{ authorizationNumber: '123456', referenceNumber: llave, idempotencyKey: llave },
      ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
    } as unknown as Parameters<typeof recordOrderPayment>[2],
    staffId,
  )
}

type CuentaVista = NonNullable<FichaVista['money']>['accounts'][number]
const laOfrece = (a: CuentaVista) => !!(a.canMarkInvoiced || a.invoicedOutsideAt)
const marcarla = (x: Contexto, { orderId, folio, invoicedOutsideAt }: CuentaVista): Paso => ({
  dice: `${invoicedOutsideAt ? 'quitar' : 'marcar'} «Ya la facturó tu contador» en ${folio}`,
  hace: () => marcarFacturadaPorFuera(x.mundo.v, x.id, orderId, { outside: !invoicedOutsideAt }, quien(x.mundo)),
})

/** Cada cosa que alguien puede hacer, con qué tan seguido sale. `null`: ahora no aplica. */
const LO_QUE_PASA: Record<string, [peso: number, arma: (x: Contexto) => Paso | null]> = {
  abonar: [
    24,
    x => {
      const falta = x.debe.falta
      // Mientras espera en la terminal siempre se niega: que no salga tanto.
      if (x.f.money!.atTerminal && x.azar.si(75)) return null
      return falta ? abono(x, parte(x.azar, falta), falta, x.azar.uno(['CASH', 'CASH', 'BANK_TRANSFER', 'CREDIT_CARD'])) : null
    },
  ],
  'abonar de más': [2, x => ({ ...abono(x, x.debe.falta + x.azar.entre(1, 5000), x.debe.falta, 'BANK_TRANSFER'), espera: 'nunca' })],
  'la misma llave otra vez': [6, x => x.ultimo && { ...x.ultimo, dice: `otra vez: ${x.ultimo.dice}`, cambia: {}, espera: 'siempre' }],
  'la misma llave para otra cosa': [
    2,
    x => {
      if (!x.ultimo) return null
      const datos = { moneyKey: x.ultimo.llave!, amount: D(x.ultimo.importe + 1), method: 'BANK_TRANSFER' as const }
      return {
        dice: 'la llave anterior con otro importe',
        hace: () => abonar(x.mundo.v, x.id, { ...datos, expectedRemaining: D(x.debe.falta) }, quien(x.mundo)),
        espera: 'nunca',
      }
    },
  ],
  'una ventana vieja': [
    8,
    x => {
      if (!x.viejas.length) return null
      const vieja = x.azar.uno(x.viejas)
      const { v } = x.mundo
      const suyo = quien(x.mundo)
      const veia = c(vieja.money!.remaining)
      const de = { ...x, f: vieja }
      const posibles: (Paso | null)[] = [
        veia && veia !== x.debe.falta ? abono(x, Math.min(veia, Math.max(x.debe.falta, 1)), veia, 'BANK_TRANSFER') : null,
        ...vieja.money!.movements.flatMap(m => {
          const hoy = x.f.money!.movements.find(o => o.id === m.id)
          if (!hoy || m.kind !== 'PAYMENT') return []
          return [
            m.refundable > 0 && m.refundable !== hoy.refundable ? regreso(x, { ...m, refundWays: [] }, 1, c(m.refundable)) : null,
            m.correctable && m.enteredAmount !== hoy.enteredAmount ? correccion(x, m, c(m.enteredAmount), c(m.enteredAmount) + 100) : null,
          ]
        }),
        ...(vieja.version === x.f.version
          ? []
          : [
              { dice: 'entregar', hace: () => entregar(v, x.id, { ...conVersion(de), expectedRemaining: D(veia), dueOn: MANANA }, suyo) },
              { dice: 'deshacer la entrega', hace: () => deshacerEntrega(v, x.id, conVersion(de), suyo) },
              { dice: 'perdonar', hace: () => perdonar(v, x.id, { ...conVersion(de), amount: D(veia), reason: 'Vieja' }, suyo) },
              { dice: 'mandar', hace: () => mandarALaTerminal(v, x.id, { ...conVersion(de), expectedRemaining: D(veia) }, suyo) },
              { dice: 'antes', hace: () => cambiarLoRecibidoAntes(v, x.id, { ...conVersion(de), amount: D(100) }, suyo) },
              { dice: 'precio', hace: () => guardarBorrador(v, x.id, { ...conVersion(de), draft: precio(50_000) }, suyo) },
              { dice: 'cancelar', hace: () => cancelar(v, x.id, { ...conVersion(de), reason: 'Vieja', keep: D(x.debe.recibido) }, suyo) },
            ]),
      ]
      const sirven = posibles.filter((p): p is Paso => !!p)
      if (!sirven.length) return null
      const elegido = x.azar.uno(sirven)
      return { ...elegido, dice: `ventana vieja: ${elegido.dice}`, espera: 'nunca', llave: undefined }
    },
  ],
  regresar: [
    14,
    x => {
      const con = cobros(x).filter(m => m.refundable > 0)
      if (!con.length) return null
      const m = x.azar.uno(con)
      const queda = c(m.refundable)
      return regreso(x, m, x.azar.si(40) ? queda : x.azar.entre(1, queda), queda)
    },
  ],
  'lo anoté mal': [
    10,
    x => {
      const con = cobros(x).filter(m => m.correctable)
      if (!con.length) return null
      const m = x.azar.uno(con)
      const entro = c(m.enteredAmount)
      return correccion(x, m, entro, x.azar.si(15) ? 0 : x.azar.entre(0, entro + Math.ceil(x.debe.falta * 1.1)))
    },
  ],
  'todavía lo debe': [
    12,
    x => {
      const con = x.f.money!.movements.filter(m => m.stillOwedAvailable)
      if (!con.length) return null
      const m = x.azar.uno(con)
      return {
        dice: `todavía debe ${m.id} (${m.amount})`,
        hace: () => todaviaLoDebe(x.mundo.v, x.id, m.id, { ...conVersion(x), ...dia(x) }, quien(x.mundo)),
        cambia: { falta: c(m.amount) },
      }
    },
  ],
  entregar: [
    7,
    x =>
      x.f.status !== 'ACCEPTED'
        ? null
        : {
            dice: `entregar debiendo ${x.debe.falta}`,
            hace: () => entregar(x.mundo.v, x.id, { ...conVersion(x), expectedRemaining: D(x.debe.falta), dueOn: MANANA }, quien(x.mundo)),
          },
  ],
  'deshacer la entrega': [
    5,
    x =>
      entregado(x) ? { dice: 'deshacer la entrega', hace: () => deshacerEntrega(x.mundo.v, x.id, conVersion(x), quien(x.mundo)) } : null,
  ],
  perdonar: [
    3,
    x =>
      x.debe.falta
        ? {
            dice: `perdonar ${x.debe.falta}`,
            hace: () =>
              perdonar(x.mundo.v, x.id, { ...conVersion(x), amount: D(x.debe.falta), reason: 'Cliente de siempre' }, quien(x.mundo)),
            cambia: { perdonado: x.debe.falta, falta: -x.debe.falta },
          }
        : null,
  ],
  'otro precio': [
    11,
    x => {
      const { entre, si, uno } = x.azar
      if (x.f.status !== 'ACCEPTED' && si(70)) return null
      // Casi siempre cabe: sube, o baja menos de lo que falta. A veces, justo lo que ya dio, o cualquier cosa.
      const nuevo = uno([
        x.debe.acordado + entre(1, 80_000),
        x.debe.acordado - entre(0, x.debe.falta),
        x.debe.acordado - x.debe.falta,
        entre(0, 300_000),
      ])
      return {
        dice: `otro precio: ${nuevo}`,
        hace: async () => {
          const { version } = await guardarBorrador(x.mundo.v, x.id, { ...conVersion(x), draft: precio(nuevo) }, quien(x.mundo))
          if (si(60)) await mandar(x.mundo.v, x.id, version, quien(x.mundo))
        },
      }
    },
  ],
  aprobar: [
    14,
    x => {
      const { draft, pending } = x.f
      const conLiga = pending && (!draft || x.azar.si(50))
      const cual = conLiga ? pending : (draft ?? pending)
      if (!cual) return null
      const sube = c(cual.total) - x.debe.acordado
      return {
        dice: `aprobar ${cual.number} por ${c(cual.total)}, ${conLiga ? 'el cliente' : 'el personal'}`,
        hace: () =>
          conLiga
            ? aprobarPorLiga(x.token, { quoteNumber: cual.number, name: 'Ana' }, { ip: '127.0.0.1' })
            : aprobarPorPersonal(x.mundo.v, x.id, { ...conVersion(x), quoteNumber: cual.number }, quien(x.mundo)),
        cambia: { acordado: sube, falta: sube },
      }
    },
  ],
  'quitar el cambio': [
    3,
    x =>
      x.f.draft || x.f.pending
        ? { dice: 'quitar el cambio', hace: () => quitarCambio(x.mundo.v, x.id, x.f.version, quien(x.mundo)) }
        : null,
  ],
  'recibido antes': [
    4,
    x => {
      // Con un abono ya no se cambia: que no salga siempre lo mismo.
      if (cobros(x).length && !x.azar.si(20)) return null
      const antes = x.azar.si(30) ? 0 : x.azar.entre(0, x.debe.acordado)
      const sube = antes - x.debe.antes
      return {
        dice: `recibido antes: ${antes}`,
        hace: () => cambiarLoRecibidoAntes(x.mundo.v, x.id, { ...conVersion(x), amount: D(antes) }, quien(x.mundo)),
        cambia: { antes: sube, falta: -sube },
      }
    },
  ],
  'mandar a la terminal': [
    9,
    x =>
      x.debe.falta && x.f.status === 'ACCEPTED'
        ? {
            dice: `mandar ${x.debe.falta} a la terminal`,
            hace: () => mandarALaTerminal(x.mundo.v, x.id, { ...conVersion(x), expectedRemaining: D(x.debe.falta) }, quien(x.mundo)),
          }
        : null,
  ],
  'la terminal cobra': [
    12,
    x => {
      const suya = abierta(x)
      // Casi siempre la que la espera; a veces, una tarjeta que ya estaba pasando cuando la quitaron.
      if (!suya || (!x.f.money!.atTerminal && !x.azar.si(15))) return null
      const [importe, propina] = [parte(x.azar, x.debe.falta), x.azar.si(30) ? x.azar.entre(1, 5000) : 0]
      const falla = x.azar.si(15)
      return {
        dice: `la terminal ${falla ? 'intenta' : 'cobra'} ${importe} con propina de ${propina}`,
        hace: () => cobraLaTerminal(x.mundo, suya.orderId, importe, propina, falla ? 'FAILED' : 'COMPLETED'),
        cambia: falla ? {} : { recibido: importe, falta: -importe },
      }
    },
  ],
  'quitar de la terminal': [
    6,
    x =>
      x.f.money!.atTerminal
        ? { dice: 'quitar de la terminal', hace: () => quitarDeLaTerminal(x.mundo.v, x.id, quien(x.mundo)), espera: 'siempre' }
        : null,
  ],
  'efectivo en el punto de venta': [
    3,
    x => {
      const suya = abierta(x)
      if (!suya) return null
      const [importe, tip] = [parte(x.azar, x.debe.falta), x.azar.si(30) ? x.azar.entre(1, 5000) : 0]
      return {
        dice: `el punto de venta cobra ${importe} en efectivo con propina de ${tip}`,
        hace: () => payCashOrder(x.mundo.v, suya.orderId, { amount: importe, tip, staffId: x.mundo.staffId, idempotencyKey: randomUUID() }),
        cambia: { recibido: importe, falta: -importe },
      }
    },
  ],
  'devolver en la terminal': [
    14,
    x => {
      const con = cobros(x).filter(m => !m.manual && m.method === 'CREDIT_CARD' && m.refundable > m.tip)
      if (!con.length) return null
      const m = x.azar.uno(con)
      const queda = c(m.refundable) - c(m.tip)
      const importe = x.azar.si(40) ? queda : x.azar.entre(1, queda)
      const datos = { authorizationNumber: '123456', referenceNumber: randomUUID(), isPartialRefund: importe < queda, currency: 'MXN' }
      const pide = { venueId: x.mundo.v, originalPaymentId: m.id, amount: importe, tipRefundCents: 0, reason: 'CUSTOMER_REQUEST' as const }
      return {
        dice: `la terminal devuelve ${importe} de ${m.id}`,
        hace: () => recordRefund(x.mundo.v, { ...pide, ...datos }, x.mundo.staffId),
        cambia: { recibido: -importe, falta: suCuenta(x, m.orderId).state === 'OPEN' ? importe : 0 },
      }
    },
  ],
  cancelar: [
    2,
    x =>
      x.f.status === 'ACCEPTED'
        ? {
            dice: `cancelar y quedarse ${x.debe.recibido}`,
            hace: () =>
              cancelar(x.mundo.v, x.id, { ...conVersion(x), reason: 'Ya no lo quiere', keep: D(x.debe.recibido) }, quien(x.mundo)),
            cambia: { falta: -x.debe.falta },
          }
        : null,
  ],
  'ya la facturó tu contador': [
    6,
    x => {
      const suyas = x.f.money!.accounts.filter(laOfrece)
      return suyas.length ? { ...marcarla(x, x.azar.uno(suyas)), espera: 'siempre' } : null
    },
  ],
  // La que ya tiene factura de Avoqado, o quedó en $0: la ficha ya no lo ofrece.
  'ya la facturó tu contador, en una ventana vieja': [
    12,
    x => {
      const suyas = x.f.money!.accounts.filter(a => !laOfrece(a))
      return suyas.length ? { ...marcarla(x, x.azar.uno(suyas)), espera: 'nunca' } : null
    },
  ],
  facturar: [
    5,
    x => {
      const suyas = x.f.money!.accounts.filter(a => a.state === 'PAID')
      if (!suyas.length) return null
      const suya = x.azar.uno(suyas)
      return {
        dice: `facturar ${suya.folio}`,
        hace: () =>
          issueCfdiForOrder({
            ...{ orderId: suya.orderId, receptor: RECEPTOR, sandbox: true, flow: 'STAFF_B' },
            ...{ expectedVenueId: x.mundo.v, staffId: x.mundo.staffId },
          } as never),
        espera: suya.invoicedOutsideAt ? 'nunca' : undefined,
      }
    },
  ],
  'abrir o cerrar la caja': [
    6,
    // Casi siempre está abierta.
    ({ mundo, azar }) =>
      mundo.caja && azar.si(60)
        ? null
        : {
            dice: mundo.caja ? 'cerrar la caja' : 'abrir la caja',
            hace: async () => {
              mundo.caja = mundo.caja ? await cerrarCaja(mundo) : await abrirCaja(mundo)
            },
            espera: 'siempre',
          },
  ],
  'insistir con uno cancelado': [
    6,
    x => {
      if (x.f.status !== 'CANCELLED') return null
      const { v } = x.mundo
      const suyo = quien(x.mundo)
      const [un] = cobros(x)
      const posibles: Paso[] = [
        abono(x, 100, 0, 'BANK_TRANSFER'),
        { dice: 'entregar', hace: () => entregar(v, x.id, { ...conVersion(x), expectedRemaining: D(0), dueOn: MANANA }, suyo) },
        { dice: 'perdonar', hace: () => perdonar(v, x.id, { ...conVersion(x), amount: D(0), reason: 'x' }, suyo) },
        { dice: 'mandar', hace: () => mandarALaTerminal(v, x.id, { ...conVersion(x), expectedRemaining: D(0) }, suyo) },
        { dice: 'deshacer la entrega', hace: () => deshacerEntrega(v, x.id, conVersion(x), suyo) },
        { dice: 'otro precio', hace: () => guardarBorrador(v, x.id, { ...conVersion(x), draft: precio(70_000) }, suyo) },
        { dice: 'recibido antes', hace: () => cambiarLoRecibidoAntes(v, x.id, { ...conVersion(x), amount: D(100) }, suyo) },
        ...(un ? [correccion(x, un, c(un.enteredAmount), c(un.enteredAmount) + 100)] : []),
        ...x.f
          .money!.movements.filter(m => m.kind === 'REFUND')
          .map(m => ({ dice: 'todavía lo debe', hace: () => todaviaLoDebe(v, x.id, m.id, { ...conVersion(x), dueOn: MANANA }, suyo) })),
      ]
      const elegido = x.azar.uno(posibles)
      return { ...elegido, dice: `cancelado: ${elegido.dice}`, espera: 'nunca', llave: undefined }
    },
  ],
}
const PESO_TOTAL = Object.values(LO_QUE_PASA).reduce((suma, [peso]) => suma + peso, 0)

const RECEPTOR = {
  ...{ rfc: 'XIA190128J61', razonSocial: 'XENON INDUSTRIAL ARTICLES', regimenFiscal: '601' },
  ...{ codigoPostal: '76343', usoCfdi: 'G03', email: 'cliente@example.test' },
}
const abrirCaja = async ({ v, staffId }: Mundo) =>
  (await openSession({ venueId: v, staffId, startingAmount: 500, deviceName: 'Caja' } as Parameters<typeof openSession>[0])).id
const cerrarCaja = async ({ v, staffId, caja }: Mundo) => {
  await closeSession({ venueId: v, staffId, staffName: 'Caja', actualAmount: 500, sessionId: caja })
  return null
}

/** Encargos, bloque 1a-3a, tarea 12: el dinero, con todo junto y al azar. Las reglas se leen de la base con SQL propio (`cuadreDeEncargos`). */
describe('Encargos: el dinero al azar', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const provider = {
    name: 'facturapi',
    ...{ createInvoice: jest.fn(), createGlobalInvoice: jest.fn(), findByExternalId: jest.fn(async () => null) },
    ...{ downloadXml: jest.fn((id: string) => xmlDeLaFila(prisma, id)), downloadPdf: jest.fn(async () => Buffer.from('%PDF')) },
  }
  const sucursales: string[] = []
  let staffId = ''
  /** Quien levanta los encargos: nunca cobra. */
  let recepcion = ''
  let minimas: jest.SpyInstance
  beforeAll(async () => {
    minimas = jest.spyOn(listaDeLaTerminal, 'versionConCuentasPorCobrar').mockReturnValue({ PAX: 1, NEXGO: 1 })
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as never)
    provider.createInvoice.mockImplementation(async () => ({
      ...{ providerInvoiceId: randomUUID(), uuid: randomUUID(), serie: 'A', folio: String(Math.floor(Math.random() * 1e6)) },
      ...{ totalCents: 0, stampedAt: new Date(), status: 'valid' as const },
    }))
    staffId = await persona()
    recepcion = await persona()
  })
  afterAll(async () => {
    minimas.mockRestore()
    for (const venueId of sucursales) {
      const suyas = { where: { venueId } }
      await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdi.deleteMany(suyas)
      await prisma.fiscalEmisor.deleteMany(suyas)
      await prisma.commissionCalculation.deleteMany(suyas)
      await prisma.commissionConfig.deleteMany(suyas)
      await prisma.cashDrawerEvent.deleteMany(suyas)
      await prisma.cashDrawerSession.deleteMany(suyas)
      await prisma.payment.deleteMany(suyas)
      await prisma.terminal.deleteMany(suyas)
    }
    await limpiar()
  })

  /** Con facturación, comisión fija de $50 por venta, una terminal que cobra encargos y la caja abierta. */
  const mundo = async (): Promise<Mundo> => {
    const v = await sucursal()
    sucursales.push(v)
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
    for (const quienEs of [staffId, recepcion])
      await prisma.staffVenue.create({ data: { staffId: quienEs, venueId: v, role: 'MANAGER', active: true } })
    await encenderIvaPorProducto(v)
    await prisma.fiscalEmisor.create({
      data: {
        ...{ venueId: v, rfc: 'AAA010101AAA', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '01000', csdStatus: 'ACTIVE' },
        ...{ globalPeriodicity: 'DIARIO', invoiceCashSales: true, includeOffTerminalSalesInGlobal: true },
      },
    })
    await prisma.commissionConfig.create({
      data: {
        ...{ venueId: v, name: 'Por venta', createdById: staffId, recipient: 'PROCESSOR', calcType: 'FIXED', defaultRate: 50 },
        ...{ includeTax: true, categoryIds: [], effectiveFrom: new Date('2020-01-01T00:00:00Z') },
      },
    })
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
    const suyo: Mundo = { v, staffId, caja: null }
    suyo.caja = await abrirCaja(suyo)
    await vender(suyo)
    return suyo
  }

  /** Lo que ya se vendía ahí: en efectivo con propina, con tarjeta, fiada y una que se devolvió en parte. */
  const vender = async ({ v }: Mundo) => {
    const venta = async (folio: string, total: number, mas: Partial<Prisma.OrderUncheckedCreateInput> = {}) => {
      const importes = { subtotal: total, taxAmount: 0, total, remainingBalance: total, contratoDePrecio: 'IVA_INCLUIDO' as const }
      const items = {
        create: { productName: folio, quantity: 1, unitPrice: total, taxAmount: 0, total, ivaTratamiento: 'IVA_16' as const },
      }
      return (await prisma.order.create({ data: { venueId: v, orderNumber: folio, servedById: staffId, ...importes, items, ...mas } })).id
    }
    await payCashOrder(v, await venta('A-1', 116), { amount: 11_600, tip: 1_000, staffId, idempotencyKey: randomUUID() })
    await cobraLaTerminal({ v, staffId, caja: null }, await venta('A-2', 232), 23_200, 2_000, 'COMPLETED')
    await venta('A-3', 145, { payLater: true, status: 'CONFIRMED', customerId: await cliente(v) })
    const conDevolucion = await venta('A-4', 348)
    await payCashOrder(v, conDevolucion, { amount: 34_800, tip: 0, staffId, idempotencyKey: randomUUID() })
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: conDevolucion } })
    await issueRefund({ venueId: v, paymentId, amount: 4_800, reason: 'OTHER', staffId })
  }
  /** Las filas de esas ventas, con sus cobros, su caja y sus comisiones. */
  const lasNormales = ({ v }: Mundo) => prisma.$queryRaw`
    WITH o AS (SELECT * FROM "Order" WHERE "venueId" = ${v} AND "workOrderId" IS NULL), p AS (SELECT p.* FROM "Payment" p JOIN o ON o.id = p."orderId")
    SELECT to_jsonb(o)::text AS fila FROM o UNION ALL SELECT to_jsonb(p)::text FROM p
    UNION ALL SELECT to_jsonb(i)::text FROM "OrderItem" i JOIN o ON o.id = i."orderId"
    UNION ALL SELECT to_jsonb(e)::text FROM "CashDrawerEvent" e JOIN p ON e."localId" LIKE '%' || p.id
    UNION ALL SELECT to_jsonb(x)::text FROM "PaymentEffect" x JOIN p ON x."paymentId" = p.id ORDER BY 1`
  /** Hoy y ayer: que la corrida pase de las 4:00 no la cambia. */
  const resumen = async ({ v }: Mundo) => {
    const ZONA = 'America/Mexico_City'
    const ayer = hoyDeNegocio(ZONA, new Date(Date.now() - 86_400_000))
    return getSalesSummary(v, {
      ...{
        startDate: inicioDelDiaDeNegocio(ayer, ZONA).toISOString(),
        endDate: finDelDiaDeNegocio(hoyDeNegocio(ZONA), ZONA).toISOString(),
      },
      ...{ timezone: ZONA, diaDeNegocio: true, includePrepaid: true },
    })
  }
  /** Lo que enseñan sus pantallas. */
  const susNumeros = async (m: Mundo) => ({
    filas: await lasNormales(m),
    resumen: await resumen(m),
    caja: await getHistory(m.v, 1, 10),
    turnos: await prisma.shift.findMany({ where: { venueId: m.v } }),
    cierre: await getEndOfDaySummary(m.v, new Date(), false, true),
    porCobrar: (await getPayLaterAgingReport(m.v)).summary,
    ventas: await fetchOrdersForExport(m.v, {}, 100),
    cobros: await fetchPaymentsForExport(m.v, {}, 100),
  })
  /** «Abonos de encargos» y lo demás: lo que entró por cuentas sin cerrar, y todo lo que entró menos lo que salió. */
  const elResumenCuadra = async (m: Mundo): Promise<string[]> => {
    const { workOrderPayments: dice = 0, tenderCommissions = 0, totalCollected, platformFees } = (await resumen(m)).summary
    const [{ abonos, todo }] = await prisma.$queryRaw<[{ abonos: number; todo: number }]>`
      SELECT COALESCE(SUM(p.amount + p."tipAmount"), 0)::float8 AS todo, COALESCE(SUM(p.amount + p."tipAmount") FILTER (
        WHERE o."workOrderId" IS NOT NULL AND o."paymentStatus" NOT IN ('PAID', 'REFUNDED')), 0)::float8 AS abonos
      FROM "Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE p."venueId" = ${m.v} AND p.status = 'COMPLETED'`
    const entro = dice + totalCollected + platformFees + tenderCommissions
    return [
      ...(c(dice) === c(abonos) ? [] : [`el resumen dice ${dice} de abonos y son ${abonos}`]),
      ...(c(entro) === c(todo) ? [] : [`abonos más neto son ${entro} y entraron ${todo}`]),
    ]
  }

  const hechos = new Map<string, { si: number; no: number }>()

  /** La ficha, la lista «Por cobrar» y la liga dicen lo mismo que la base, y la base lo que se fue contestando. */
  const loQueDicenDistinto = async (x: Contexto): Promise<string[]> => {
    const [base, liga, lista] = await Promise.all([
      segunLaBase(x.id),
      leerEncargoPublico(x.token),
      listarEncargos(x.mundo.v, { view: 'owed', page: 1, pageSize: 100, sinContacto: true }),
    ])
    const { acordado, antes, recibido, perdonado, falta } = base
    x.cobros = base.cobros
    const { money: m, status } = x.f
    const enLaLista = lista.items.find(i => i.id === x.id)
    const dicen: [string, unknown, unknown][] = [
      [
        'lo contestado',
        x.debe,
        { acordado: c(acordado), antes: c(antes), recibido: c(recibido), perdonado: c(perdonado), falta: c(falta) },
      ],
      [
        'la ficha',
        {
          acordado: m!.agreed,
          antes: m!.receivedBefore,
          recibido: m!.received,
          perdonado: m!.forgiven,
          falta: m!.remaining,
          regresado: m!.returned,
        },
        { acordado, antes, recibido, perdonado, falta, regresado: base.regresado },
      ],
      [
        'la liga',
        { recibido: liga!.received, antes: liga!.receivedBefore ?? 0, falta: liga!.remaining, perdonado: liga!.forgiven ?? 0 },
        { recibido: c(recibido + antes) / 100, antes, falta, perdonado: status === 'CANCELLED' ? (liga!.forgiven ?? 0) : perdonado },
      ],
      ['la lista', enLaLista?.remaining ?? null, status === 'DELIVERED' && falta > 0 ? falta : null],
      ['el total de la lista', c(lista.owedTotal!), lista.items.reduce((suma, i) => suma + c(i.remaining!), 0)],
    ]
    return dicen.flatMap(([quienDice, dice, es]) =>
      JSON.stringify(dice) === JSON.stringify(es) ? [] : [`${quienDice}: ${JSON.stringify(dice)}, y es ${JSON.stringify(es)}`],
    )
  }

  const secuencia = async (n: number, suyo: Mundo) => {
    const azar = azarDe(SEMILLA * 1000 + n)
    const { entre, si } = azar
    // Cada una empieza igual, para poder repetirla sola.
    suyo.caja ??= await abrirCaja(suyo)
    const acordado = si(20) ? entre(1, 100) * 1000 : entre(100, 300_000)
    const antes = si(25) ? entre(0, Math.max(0, acordado - 2)) : 0
    const draft = { ...precio(acordado), depositAmount: si(50) ? Math.floor(acordado / 2) / 100 : 0 }
    const nuevo = await crearEncargo(
      suyo.v,
      alta(await cliente(suyo.v), { draft, receivedBefore: antes / 100 || undefined }),
      quien({ ...suyo, staffId: recepcion }),
    )
    const f = await aprobarPorPersonal(suyo.v, nuevo.id, { expectedVersion: nuevo.version, quoteNumber: 1 }, quien(suyo))
    const { publicToken: token } = await prisma.workOrder.findUniqueOrThrow({ where: { id: f.id } })
    const debe: Dinero = { acordado, antes, recibido: 0, perdonado: 0, falta: acordado - antes }
    const x: Contexto = { azar, mundo: suyo, id: f.id, token, f, debe, cobros: 0, ultimo: null, viejas: [] }

    const dichos = [`${f.folio} de ${acordado}, con ${antes} de antes`]
    const falla = (mal: string) => {
      throw new Error(`SEMILLA=${SEMILLA} PASOS=${PASOS_POR_SECUENCIA} SECUENCIA=${n}\n  ${dichos.join('\n  ')}\n  → ${mal}`)
    }
    let cerradas = await contenidoDeLasCerradas(suyo.v)
    const cuantos = entre(6, PASOS_POR_SECUENCIA)
    for (let i = 1; i <= cuantos; i++) {
      let cual = ''
      let paso: Paso | null = null
      while (!paso) {
        let tiro = entre(1, PESO_TOTAL)
        for (const [nombre, [peso, arma]] of Object.entries(LO_QUE_PASA)) {
          tiro -= peso
          if (tiro > 0) continue
          cual = nombre
          paso = arma(x)
          break
        }
      }
      dichos.push(`${i}. ${paso.dice}`)
      const habia = x.cobros
      let dada: unknown
      const error = await insiste(paso.hace)().then(
        r => void (dada = r),
        // El panel contesta ésta con su motivo y un 404 (`cfdi.dashboard.controller`).
        e => (e instanceof NoFacturableError && e.motivo ? { statusCode: 404, code: e.motivo.code, message: e.motivo.texto } : e),
      )
      const cuenta = hechos.get(cual) ?? { si: 0, no: 0 }
      hechos.set(cual, cuenta)
      cuenta[error ? 'no' : 'si']++
      if (error) {
        dichos.push(`   no: ${error.statusCode} ${error.code ?? ''} ${error.message}`)
        if (!(error.statusCode! >= 400 && error.statusCode! < 500 && error.message))
          falla(`no es una respuesta para la persona: ${error.stack}`)
        if (paso.espera === 'siempre') falla('tenía que aceptarse')
      } else {
        if (paso.espera === 'nunca') falla('tenía que negarse')
        for (const [que, cuanto] of Object.entries(paso.cambia ?? {})) x.debe[que as keyof Dinero] += cuanto
        if (paso.llave && !paso.dice.startsWith('otra vez')) x.ultimo = paso as Contexto['ultimo']
      }
      x.viejas.push(x.f)
      // Casi todo contesta la ficha; lo de la terminal, el punto de venta, la liga y la factura, no.
      x.f = (dada as FichaVista | undefined)?.version ? (dada as FichaVista) : await fichaDe(suyo.v, x.id, quien(suyo))
      if (x.f.status === 'CANCELLED') x.debe.falta = 0

      const [noCuadra, distinto, ahora] = await Promise.all([loQueNoCuadra(suyo.v), loQueDicenDistinto(x), contenidoDeLasCerradas(suyo.v)])
      const mal = [...noCuadra, ...distinto]
      if (error && x.cobros !== habia) mal.push('se negó, pero dejó un movimiento')
      for (const [id, decia] of cerradas) if (ahora.get(id) !== decia) mal.push(`una venta cerrada cambió: «${decia}» → «${ahora.get(id)}»`)
      if (mal.length) falla(mal.join('\n  → '))
      cerradas = ahora
    }
    const mal = await elResumenCuadra(suyo)
    if (mal.length) falla(mal.join('\n  → '))
  }

  it(`${SOLO ? `la secuencia ${SOLO}` : `${SECUENCIAS} secuencias`}: tras cada paso el dinero cuadra y todos dicen lo mismo, y las ventas de siempre no se mueven`, async () => {
    const vecina = await mundo()
    const eran = await susNumeros(vecina)
    const desde = Date.now()
    const fila = SOLO ?? Array.from({ length: SECUENCIAS }, (_, i) => i + 1)
    await Promise.all(
      Array.from({ length: Math.min(CARRILES, fila.length) }, async () => {
        while (fila.length) {
          // Una sucursal con cientos de encargos sólo haría lenta la prueba.
          const suyo = await mundo()
          const normales = await lasNormales(suyo)
          for (const n of fila.splice(0, 15)) await secuencia(n, suyo)
          expect(await lasNormales(suyo)).toEqual(normales)
        }
      }),
    )
    console.info(`${Date.now() - desde} ms`, Object.fromEntries([...hechos].map(([que, { si, no }]) => [que, `${si} sí, ${no} no`])))
    expect(await susNumeros(vecina)).toEqual(eran)

    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '1 day' WHERE "venueId" = ANY(${sucursales})`
    const casos = await prisma.$queryRawUnsafe<CandidatoDelVigilante[]>(buildWatchdogSql().casos)
    expect(casos.filter(x => sucursales.includes(x.venue_id))).toEqual([])

    // Una corrida que no hizo de todo, o que no le dijo que no a nadie, no probó nada.
    if (SOLO || SECUENCIAS < CUANTAS) return
    const [nunca, soloSi] = [/de más|ventana vieja|otra cosa|cancelado/, /caja|otra vez|quitar de/]
    for (const que of Object.keys(LO_QUE_PASA)) {
      const { si, no } = hechos.get(que) ?? { si: 0, no: 0 }
      expect(nunca.test(que) ? no : si).toBeGreaterThan(5)
      if (soloSi.test(que)) expect([que, no]).toEqual([que, 0])
    }
  })
})
