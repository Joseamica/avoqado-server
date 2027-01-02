import { randomUUID } from 'crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import { autofacturaController } from '@/controllers/public/cfdi.public.controller'
import { updateCustomerMetrics } from '@/services/dashboard/customer.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueGlobalForEmisor } from '@/services/fiscal/cfdiGlobal.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { closeSession, openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { abrirCasosDelVigilante } from '@/services/moneyCases/casosDelVigilante'
import * as listaDeLaTerminal from '@/services/tpv/cuentasPorCobrar.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { abonar, mandarALaTerminal, quitarDeLaTerminal } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { cambiarLoRecibidoAntes } from '@/services/workOrders/cambioDePrecio'
import { encargoCambiado, type Actor } from '@/services/workOrders/candado'
import { aprobarPorLiga, aprobarPorPersonal, cancelar } from '@/services/workOrders/cotizacion.service'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { deshacerEntrega, entregar, perdonar } from '@/services/workOrders/entregar.service'
import { marcarFacturadaPorFuera } from '@/services/workOrders/facturaPorFuera'
import type { FichaVista } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { esperarBloqueado, formadas } from '../../__helpers__/candadosDePostgres'
import { loQueNoCuadra, segunLaBase } from '../../__helpers__/cuadreDeEncargos'
import { alta, borrador, escenarioDeEncargos, insiste, pieza } from '../../__helpers__/encargos'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'
import { delVigilante } from '../../__helpers__/vigilante'

// Cada par ocupa varias conexiones mientras espera. Sin decir cuántas, son las que salgan de los procesadores de la máquina: con 3 no alcanza.
jest.mock('@/utils/prismaClient', () => {
  const url = new URL(process.env.DATABASE_URL!)
  url.searchParams.set('connection_limit', '20')
  process.env.DATABASE_URL = url.toString()
  return jest.requireActual('@/utils/prismaClient')
})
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
jest.setTimeout(240_000)

/**
 * El único par que no siempre termina como de una en una: si el regreso de ese abono se formó antes, la corrección se niega sin dejar nada («el
 * encargo cambió»), porque lo que iba a corregir ya no es lo que se veía. Nunca se niega el regreso.
 */
const CORRIGE = /(^|\s)eran \$/
const SE_NIEGA = (par: readonly string[]) => par.some(a => CORRIGE.test(a)) && par.some(a => a.startsWith('regresar'))
/** Cuántos pares a la vez, cada uno en su sucursal. */
const CARRILES = 4
const D = (pesos: number) => new Prisma.Decimal(pesos)
const MANANA = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
const precio = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })

interface Mundo {
  v: string
  /** La caja, abierta. */
  sesion: string
  emisorId: string
}
/** Lo que tiene enfrente quien va a tocar el botón: la ficha como estaba cuando la abrió. */
interface Ventana extends Mundo {
  id: string
  token: string
  f: FichaVista
  yo: Actor
  /** La misma para las dos ventanas: quien toca dos veces, o su petición que llega repetida. */
  llave: string
}
/** Arma la petición con lo que se ve, y la hace después: entre una cosa y otra pudo pasar todo. */
type Accion = (x: Ventana) => () => Promise<unknown>

const falta = (x: Ventana) => x.f.money!.remaining
const version = (x: Ventana) => ({ expectedVersion: x.f.version })
/** Del más viejo al más nuevo. */
const abonos = (x: Ventana) => x.f.money!.movements.filter(m => m.kind === 'PAYMENT').reverse()
const cuentas = (x: Ventana) => x.f.money!.accounts
const abierta = (x: Ventana) => cuentas(x).find(a => a.state === 'OPEN')!.orderId
const dia = (x: Ventana) => (x.f.status === 'DELIVERED' ? { dueOn: MANANA } : {})

const abona =
  (cuanto: number | 'todo', method: 'CASH' | 'BANK_TRANSFER' = 'BANK_TRANSFER', laMisma = false): Accion =>
  x => {
    const amount = D(cuanto === 'todo' ? falta(x) : cuanto)
    const pedido = { moneyKey: laMisma ? x.llave : randomUUID(), amount, method, expectedRemaining: D(falta(x)) }
    return () => abonar(x.v, x.id, pedido, x.yo)
  }
const regresa =
  (cuanto: number, how: 'CASH' | 'SAME' = 'SAME', laMisma = false): Accion =>
  x => {
    const [m] = abonos(x)
    const pedido = { seenRefundable: D(m.refundable), amount: D(cuanto), how, ...dia(x) }
    const moneyKey = laMisma ? x.llave : randomUUID()
    return () => regresarDinero(x.v, x.id, m.id, { moneyKey, ...pedido }, x.yo)
  }
const corrige =
  (actual: number, laMisma = false): Accion =>
  x => {
    const [m] = abonos(x)
    const pedido = { seenAmount: D(m.enteredAmount), actualAmount: D(actual), ...dia(x) }
    const moneyKey = laMisma ? x.llave : randomUUID()
    return () => corregirAbono(x.v, x.id, m.id, { moneyKey, ...pedido }, x.yo)
  }
/** La terminal ya tiene la tarjeta aprobada: ese cobro no se puede negar. */
const tarjeta =
  (cuanto: number): Accion =>
  x => {
    const [orderId, llave] = [abierta(x), randomUUID()]
    const { staffId } = x.yo
    const cobro = {
      ...{ venueId: x.v, staffId, amount: cuanto * 100, tip: 0, status: 'COMPLETED', method: 'CREDIT_CARD', source: 'TPV' },
      ...{ splitType: 'FULLPAYMENT', authorizationNumber: '123456', referenceNumber: llave, idempotencyKey: llave },
      ...{ paidProductsId: [], currency: 'MXN', isInternational: false },
    }
    return () => recordOrderPayment(x.v, orderId, cobro as unknown as Parameters<typeof recordOrderPayment>[2], staffId)
  }
const enElPos =
  (cuanto: number): Accion =>
  x => {
    const [orderId, idempotencyKey] = [abierta(x), randomUUID()]
    return () => payCashOrder(x.v, orderId, { amount: cuanto * 100, tip: 0, staffId: x.yo.staffId, idempotencyKey })
  }
/** «Pago manual» de la ficha de la venta, que no dice cuánto veía que faltaba. */
const pagoManual =
  (amount: string): Accion =>
  x => {
    const llave = { idempotencyKey: randomUUID() }
    const pago = { orderId: abierta(x), amount, tipAmount: '0', method: 'BANK_TRANSFER', source: 'OTHER', ...llave } as const
    return () => createManualPayment(x.v, x.yo.staffId, pago)
  }
const entrega: Accion = x => () => entregar(x.v, x.id, { ...version(x), expectedRemaining: D(falta(x)), dueOn: MANANA }, x.yo)
const perdona: Accion = x => () => perdonar(x.v, x.id, { ...version(x), amount: D(falta(x)), reason: 'Cliente de siempre' }, x.yo)
const cancela: Accion = x => () => cancelar(x.v, x.id, { ...version(x), reason: 'Ya no lo quiere', keep: D(x.f.money!.received) }, x.yo)
const manda: Accion = x => () => mandarALaTerminal(x.v, x.id, { ...version(x), expectedRemaining: D(falta(x)) }, x.yo)
const quita: Accion = x => () => quitarDeLaTerminal(x.v, x.id, x.yo)
const apruebaElNegocio: Accion = x => () => aprobarPorPersonal(x.v, x.id, { ...version(x), quoteNumber: 2 }, x.yo)
const apruebaElCliente: Accion = x => () => aprobarPorLiga(x.token, { quoteNumber: 2, name: 'Cliente Prueba' }, { ip: '203.0.113.7' })

type Hacer = (accion: Accion) => Promise<void>
type Antes = (hacer: Hacer) => Promise<void>
interface Desde {
  antes: Antes
  /** Se cruza cada par de éstas, también la misma dos veces. */
  acciones: Record<string, Accion>
  /** Éstas, sólo contra las de arriba: entre ellas ya se cruzaron en otro punto de partida. */
  contra?: Record<string, Accion>
  /** Y éstas, sólo consigo mismas. */
  repetidas?: Record<string, Accion>
}
const DESDE: Record<string, Desde> = {
  'recién aprobado': {
    antes: async () => undefined,
    acciones: {
      'abonar $300': abona(300),
      'pagar todo en efectivo': abona('todo', 'CASH'),
      'anotar $200 de antes': x => () => cambiarLoRecibidoAntes(x.v, x.id, { ...version(x), amount: D(200) }, x.yo),
      'mandar a la terminal': manda,
      'entregar debiendo': entrega,
      perdonar: perdona,
      cancelar: cancela,
    },
    repetidas: { 'abonar $300 con la misma llave': abona(300, 'BANK_TRANSFER', true) },
  },
  'con $300 dados': {
    antes: hacer => hacer(abona(300)),
    acciones: {
      'abonar $400': abona(400),
      'un pago manual de $700': pagoManual('700'),
      '$700 en efectivo en el punto de venta': enElPos(700),
      'la tarjeta de $700': tarjeta(700),
      'regresar $100': regresa(100),
      'eran $500': corrige(500),
      'eran $200': corrige(200),
      'mandar a la terminal': manda,
      'entregar debiendo': entrega,
      perdonar: perdona,
      cancelar: cancela,
    },
    repetidas: { 'regresar $100 con la misma llave': regresa(100, 'SAME', true), 'eran $500 con la misma llave': corrige(500, true) },
  },
  'con $300 dados y un cambio a $800 por aprobar': {
    antes: async hacer => {
      await hacer(abona(300))
      await hacer(x => () => guardarBorrador(x.v, x.id, { ...version(x), draft: precio(800) }, x.yo))
    },
    acciones: {
      'el negocio aprueba': apruebaElNegocio,
      'el cliente aprueba': apruebaElCliente,
      'quitar el cambio': x => () => quitarCambio(x.v, x.id, x.f.version, x.yo),
    },
    contra: {
      'abonar $600': abona(600),
      'la tarjeta de $700': tarjeta(700),
      'regresar $100': regresa(100),
      'eran $900': corrige(900),
      'mandar a la terminal': manda,
      entregar: entrega,
      perdonar: perdona,
      cancelar: cancela,
    },
  },
  'pagado, con $50 regresados y un Adicional de $400': {
    antes: async hacer => {
      await hacer(abona('todo'))
      await hacer(x => () => guardarBorrador(x.v, x.id, { ...version(x), draft: precio(1400) }, x.yo))
      await hacer(apruebaElNegocio)
      await hacer(regresa(50))
    },
    acciones: {
      'de lo pagado eran $900': corrige(900),
      'de lo pagado eran $1,100': corrige(1100),
      'regresar $200 de lo pagado': regresa(200),
      'los $50 todavía los debe': x => {
        const { id } = x.f.money!.movements.find(m => m.kind === 'REFUND')!
        return () => todaviaLoDebe(x.v, x.id, id, { ...version(x), ...dia(x) }, x.yo)
      },
    },
    contra: {
      'abonar $100 al Adicional': abona(100),
      'la tarjeta de $400': tarjeta(400),
      'entregar debiendo': entrega,
      perdonar: perdona,
      cancelar: cancela,
    },
  },
  'entregado, y debe $700': {
    antes: async hacer => {
      await hacer(abona(300))
      await hacer(entrega)
    },
    acciones: {
      'deshacer la entrega': x => () => deshacerEntrega(x.v, x.id, version(x), x.yo),
      'regresar $100': regresa(100),
      'eran $200': corrige(200),
    },
    contra: { 'abonar $400': abona(400), 'la tarjeta de $700': tarjeta(700), perdonar: perdona },
  },
  'con $300 dados, esperando en la terminal': {
    antes: async hacer => {
      await hacer(abona(300))
      await hacer(manda)
    },
    acciones: { 'la tarjeta de $700': tarjeta(700), 'la tarjeta de $200': tarjeta(200), quitar: quita },
    contra: {
      '$700 en efectivo en el punto de venta': enElPos(700),
      'abonar $400': abona(400),
      'eran $500': corrige(500),
      entregar: entrega,
      perdonar: perdona,
      cancelar: cancela,
    },
  },
}

/** Encargos, bloque 1a-3a, tarea 12: dos personas a la vez. Que se cruzaron no se supone: se ve en Postgres (`formadas`). */
describe('Encargos: dos a la vez', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const provider = {
    name: 'facturapi',
    ...{ createInvoice: jest.fn(), createGlobalInvoice: jest.fn(), findByExternalId: jest.fn(async () => null) },
    ...{ downloadXml: jest.fn((id: string) => xmlDeLaFila(prisma, id)), downloadPdf: jest.fn(async () => Buffer.from('%PDF')) },
  }
  /** Quien tapa y mira, con sus propias conexiones: las de la aplicación son para las dos personas. */
  const mirador = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } })
  const sucursales: string[] = []
  let [una, otra] = ['', '']
  let minimas: jest.SpyInstance
  beforeAll(async () => {
    minimas = jest.spyOn(listaDeLaTerminal, 'versionConCuentasPorCobrar').mockReturnValue({ PAX: 1 })
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as never)
    for (const timbra of [provider.createInvoice, provider.createGlobalInvoice])
      timbra.mockImplementation(async () => ({
        ...{ providerInvoiceId: randomUUID(), uuid: randomUUID(), serie: 'A', folio: randomUUID().slice(0, 8) },
        ...{ totalCents: 0, stampedAt: new Date(), status: 'valid' as const },
      }))
    una = await persona()
    otra = await persona()
  })
  afterAll(async () => {
    minimas.mockRestore()
    await mirador.$disconnect()
    for (const venueId of sucursales) {
      const suyas = { where: { venueId } }
      await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdi.deleteMany(suyas)
      await prisma.fiscalEmisor.deleteMany(suyas)
      await prisma.moneyAnomaly.deleteMany(suyas)
      await prisma.commissionCalculation.deleteMany(suyas)
      await prisma.commissionConfig.deleteMany(suyas)
      await prisma.cashDrawerEvent.deleteMany(suyas)
      await prisma.cashDrawerSession.deleteMany(suyas)
      await prisma.payment.deleteMany(suyas)
      await prisma.terminal.deleteMany(suyas)
    }
    await limpiar()
  })

  /** Con facturación, comisión fija, una terminal que cobra encargos y la caja abierta. */
  const mundo = async (): Promise<Mundo> => {
    const v = await sucursal()
    sucursales.push(v)
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
    await prisma.staffVenue.createMany({ data: [una, otra].map(staffId => ({ staffId, venueId: v, role: 'MANAGER' as const })) })
    await encenderIvaPorProducto(v)
    const { id: emisorId } = await prisma.fiscalEmisor.create({
      data: {
        ...{ venueId: v, rfc: 'AAA010101AAA', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '01000', csdStatus: 'ACTIVE' },
        ...{ globalPeriodicity: 'DIARIO', invoiceCashSales: true, includeOffTerminalSalesInGlobal: true, autofacturaSinComercio: true },
      },
    })
    await prisma.commissionConfig.create({
      data: {
        ...{ venueId: v, name: 'Por venta', createdById: una, recipient: 'PROCESSOR', calcType: 'FIXED', defaultRate: 50 },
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
    const { id: sesion } = await openSession({ venueId: v, staffId: una, startingAmount: 500, deviceName: 'Caja' } as Parameters<
      typeof openSession
    >[0])
    return { v, emisorId, sesion }
  }

  const quien = (staffId: string): Actor => ({
    ...{ staffId, verCostos: false, verLiga: true },
    ...{ cobrar: true, sacarEfectivo: true, fiar: true, devolver: true, facturar: true },
  })
  type Encargo = Pick<Ventana, 'id' | 'token' | 'llave'>
  const ventana = async (m: Mundo, e: Encargo, staffId: string): Promise<Ventana> => {
    const yo = quien(staffId)
    return { ...m, ...e, yo, f: await fichaDe(m.v, e.id, yo) }
  }
  /** De $1,000, aprobado, y con lo que pasó `antes`. */
  const encargo = async (m: Mundo, antes: Antes): Promise<Encargo> => {
    const nuevo = await crearEncargo(m.v, alta(await cliente(m.v), { draft: precio(1000) }), quien(una))
    await aprobarPorPersonal(m.v, nuevo.id, { expectedVersion: nuevo.version, quoteNumber: 1 }, quien(una))
    const { publicToken: token } = await prisma.workOrder.findUniqueOrThrow({ where: { id: nuevo.id } })
    const e = { id: nuevo.id, token, llave: randomUUID() }
    await antes(async accion => void (await insiste(accion(await ventana(m, e, una)))()))
    return e
  }

  /** Todo lo que quedó guardado de ese encargo, sin ids ni horas. */
  const quedo = async ({ id }: Encargo) => {
    const { acceptedQuote, orders, ...w } = await prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: {
        acceptedQuote: { select: { number: true, acceptedVia: true } },
        orders: { include: { payments: true }, orderBy: { orderNumber: 'asc' } },
      },
    })
    const folio = (orderId: unknown) => orders.find(o => o.id === orderId)?.orderNumber.replace(/^E-\d+/, 'E')
    const cobros = orders.flatMap(o => o.payments)
    const caja = await prisma.cashDrawerEvent.findMany({
      where: { localId: { in: cobros.flatMap(p => [`srv-cash-sale:${p.id}`, `srv-refund:${p.id}`]) } },
    })
    const pasos = await prisma.activityLog.findMany({ where: { entity: 'WorkOrder', entityId: id }, select: { action: true } })
    return {
      encargo: [w.status, w.version, acceptedQuote?.number, acceptedQuote?.acceptedVia, Number(w.receivedBefore ?? 0), !!w.creditDueOn],
      dinero: await segunLaBase(id),
      // Abrir la cuenta y cobrar son dos transacciones: si el cobro ya no cupo, su cuenta queda sin nada y la usa el que sigue.
      cuentas: orders
        .filter(o => o.payments.length || o.payLater || o.terminalRequestedAt || Number(o.discountAmount))
        .map(o => [
          ...[folio(o.id), o.status, o.paymentStatus, Number(o.total), Number(o.discountAmount), Number(o.remainingBalance)],
          ...[o.payLater ? 'por cobrar' : '', o.terminalRequestedAt ? 'en la terminal' : ''],
        ]),
      cobros: cobros
        .filter(p => p.status === 'COMPLETED')
        .map(p => {
          const de = (p.processorData ?? {}) as Prisma.JsonObject
          const marcas = [de.corrige && 'corrige', de.correccion && 'corrección', de.debidaEn && `debida en ${folio(de.debidaEn)}`]
          return [folio(p.orderId), p.type, p.method, Number(p.amount), Number(p.reopenedAmount ?? 0), ...marcas.filter(Boolean)].join(' ')
        })
        .sort(),
      caja: caja.map(e => `${e.type} ${e.amount}`).sort(),
      pasos: pasos.map(p => p.action.replace('WORK_ORDER_', '')).sort(),
    }
  }

  /** Lo que se le contesta. Un interbloqueo que le llega a la persona, o algo que no se entiende, no es una respuesta. */
  const contesta = (r: PromiseSettledResult<unknown>): string => {
    if (r.status === 'fulfilled') return 'sí'
    const { statusCode, code, message, stack } = r.reason as { statusCode?: number; code?: string; message?: string; stack?: string }
    const entendible = !!statusCode && statusCode >= 400 && statusCode < 500 && !!message && code !== 'PAYMENT_RETRY_REQUIRED'
    return entendible ? 'no' : `⚠️ ${statusCode} ${code} ${stack}`
  }
  const sola = (hace: () => Promise<unknown>) => Promise.allSettled([hace()]).then(([r]) => r)
  /** Las filas donde se forman: sus cuentas y el encargo. */
  const suFila =
    ({ id }: Encargo) =>
    async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "workOrderId" = ${id} FOR UPDATE`
      await tx.$queryRaw`SELECT 1 FROM "WorkOrder" WHERE id = ${id} FOR UPDATE`
    }

  /** Lo que contesta cada una y lo que queda. Las dos ventanas ya estaban abiertas. */
  const correr = async (m: Mundo, antes: Antes, a: Accion, b: Accion, como: 'a, b' | 'b, a' | 'sólo a' | 'sólo b' | 'a la vez') => {
    const e = await encargo(m, antes)
    const [haceA, haceB] = [insiste(a(await ventana(m, e, una))), insiste(b(await ventana(m, e, otra)))]
    const nada = { status: 'rejected', reason: encargoCambiado() } as const
    let rs: PromiseSettledResult<unknown>[]
    if (como === 'a la vez') rs = await formadas(mirador, suFila(e), haceA, haceB)
    else if (como === 'b, a') rs = [await sola(haceB), await sola(haceA)].reverse()
    else rs = [como === 'sólo b' ? nada : await sola(haceA), como === 'sólo a' ? nada : await sola(haceB)]
    return { contestaron: rs.map(contesta), ...(await quedo(e)) }
  }

  it.each(Object.entries(DESDE))('de $1,000 %s: cada par termina como si hubieran pasado de una en una', async (_desde, de) => {
    const nombres = Object.keys(de.acciones)
    const acciones = { ...de.acciones, ...de.contra, ...de.repetidas }
    const pares = [
      ...nombres.flatMap((a, i) => [...nombres.slice(i), ...Object.keys(de.contra ?? {})].map(b => [a, b] as const)),
      ...Object.keys(de.repetidas ?? {}).map(a => [a, a] as const),
    ]
    const [fila, mal]: [(readonly [string, string])[], string[]] = [[...pares], []]
    await Promise.all(
      Array.from({ length: CARRILES }, async () => {
        const m = await mundo()
        for (let par = fila.shift(); par; par = fila.shift()) {
          const [a, b] = [acciones[par[0]], acciones[par[1]]]
          const sale = async (como: Parameters<typeof correr>[4]) => JSON.stringify(await correr(m, de.antes, a, b, como))
          const deUnaEnUna = [await sale('a, b'), await sale('b, a')]
          for (const alReves of a === b ? [false] : [false, true]) {
            const juntas = alReves ? await correr(m, de.antes, b, a, 'a la vez') : await correr(m, de.antes, a, b, 'a la vez')
            if (alReves) juntas.contestaron.reverse()
            if (par.some((accion, i) => accion.startsWith('la tarjeta') && juntas.contestaron[i] !== 'sí'))
              mal.push(`${par.join(' × ')}: se perdió la tarjeta`)
            const salio = JSON.stringify(juntas)
            if (deUnaEnUna.includes(salio)) continue
            if (SE_NIEGA(par) && salio === (await sale(CORRIGE.test(par[0]) ? 'sólo b' : 'sólo a'))) continue
            mal.push(
              `${par.join(' × ')}${alReves ? ' (al revés)' : ''}\n  a la vez: ${salio}\n  a, b:     ${deUnaEnUna[0]}\n  b, a:     ${deUnaEnUna[1]}`,
            )
          }
        }
        // Una tarjeta que llega cuando ya no se debía entra de más a propósito.
        mal.push(...(await loQueNoCuadra(m.v, { conDeMas: true })))
      }),
    )
    expect(mal.join('\n\n')).toBe('')
  })

  it.each(['perdonar', 'la tarjeta'])(
    'primero %s: la tarjeta aprobada siempre se anota, y si ya no se debía abre su caso',
    async primero => {
      const m = await mundo()
      const e = await encargo(m, hacer => hacer(abona(300)))
      const [haceA, haceB] = [perdona(await ventana(m, e, una)), tarjeta(700)(await ventana(m, e, otra))]
      const fila = primero === 'perdonar' ? [haceA, haceB] : [haceB, haceA]
      expect((await formadas(mirador, suFila(e), ...fila)).map(contesta)).toEqual(primero === 'perdonar' ? ['sí', 'sí'] : ['sí', 'no'])
      expect(await segunLaBase(e.id)).toMatchObject({ recibido: 1000, perdonado: primero === 'perdonar' ? 700 : 0, falta: 0 })

      await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '1 day' WHERE "venueId" = ${m.v}`
      await abrirCasosDelVigilante(await delVigilante(m.v))
      const casos = await prisma.moneyAnomaly.findMany({ where: { venueId: m.v } })
      expect(casos.map(c => c.category)).toEqual(primero === 'perdonar' ? ['WATCHDOG_OVERPAYMENT'] : [])
    },
  )

  it('marcarla por fuera, la factura que pide el cliente y la global: sale una sola, en cualquier orden', async () => {
    const PIDE = ['marca', 'cliente', 'global'] as const
    const ganaron: string[] = []
    for (const primera of PIDE)
      for (const segunda of PIDE.filter(p => p !== primera)) {
        // Cada vez en otra sucursal: la global de un día sale una vez.
        const m = await mundo()
        const e = await encargo(m, hacer => hacer(abona('todo')))
        const x = await ventana(m, e, una)
        const [{ orderId }] = cuentas(x)
        const { accessKey } = await prisma.digitalReceipt.create({ data: { paymentId: abonos(x)[0].id, dataSnapshot: {} } })
        const receptor = {
          rfc: 'XIA190128J61',
          razonSocial: 'XENON INDUSTRIAL ARTICLES',
          regimenFiscal: '601',
          codigoPostal: '76343',
          usoCfdi: 'G03',
        }
        const hace = {
          marca: () => marcarFacturadaPorFuera(m.v, e.id, orderId, { outside: true }, x.yo),
          // Estas dos no truenan cuando no sale: una contesta por HTTP y la otra con su estado. Se vuelve su error, para leerlas con `contesta`.
          cliente: async () => {
            const res = {
              statusCode: 200,
              message: '',
              status: (statusCode: number) => Object.assign(res, { statusCode }),
              json: (cuerpo: { error?: string }) => void (res.message = cuerpo.error ?? ''),
            }
            await autofacturaController({ params: { accessKey }, body: receptor } as never, res as never)
            if (res.statusCode >= 400) throw Object.assign(new Error(res.message), { statusCode: res.statusCode })
          },
          global: async () => {
            const { status } = await issueGlobalForEmisor({ emisorId: m.emisorId, now: new Date(Date.now() + 86_400_000), sandbox: true })
            if (status !== 'STAMPED') throw Object.assign(new Error(status), { statusCode: status === 'NOTHING_TO_INVOICE' ? 409 : 500 })
          },
        }
        const [tercera] = PIDE.filter(p => p !== primera && p !== segunda)
        const rs = await formadas(mirador, suFila(e), hace[primera], hace[segunda], hace[tercera])
        expect([primera, segunda, ...rs.map(contesta)]).toEqual([primera, segunda, 'sí', 'no', 'no'])
        const cuenta = await prisma.order.findUniqueOrThrow({
          where: { id: orderId },
          include: { cfdis: { where: { status: 'STAMPED' } }, enGlobales: { where: { cfdi: { status: 'STAMPED' } } } },
        })
        const quedo = [cuenta.invoicedOutsideAt && 'marca', ...cuenta.cfdis.map(() => 'cliente'), ...cuenta.enGlobales.map(() => 'global')]
        ganaron.push(`${primera}, ${segunda}: ${quedo.filter(Boolean).join(' y ')}`)
      }
    expect(ganaron).toEqual(PIDE.flatMap(a => PIDE.filter(b => b !== a).map(b => `${a}, ${b}: ${a}`)))
  })

  it.each([
    ['abonar $300 en efectivo', abona(300, 'CASH')],
    ['regresar $100 en efectivo', regresa(100, 'CASH')],
  ])('cerrar la caja y %s: o entra al corte que se firma, o queda fuera; nunca a medias', async (_que, accion) => {
    for (const cierraPrimero of [true, false]) {
      const m = await mundo()
      const e = await encargo(m, hacer => hacer(abona(300, 'CASH')))
      const cierra = () =>
        closeSession({ venueId: m.v, staffId: otra, staffName: 'Persona Prueba', sessionId: m.sesion, actualAmount: 800 })
      const mueve = accion(await ventana(m, e, una))
      const tapar = async (tx: Prisma.TransactionClient) => {
        await suFila(e)(tx)
        await tx.$queryRaw`SELECT 1 FROM "CashDrawerSession" WHERE id = ${m.sesion} FOR UPDATE`
      }
      const [primero, segundo] = cierraPrimero ? [cierra, mueve] : [mueve, cierra]
      const rs = await formadas(mirador, tapar, primero, segundo)
      expect(rs.map(contesta)).toEqual(['sí', 'sí'])
      expect(await loQueNoCuadra(m.v)).toEqual([])
      const [corte] = await prisma.$queryRaw<[{ firmado: number; suma: number }]>`
        SELECT (s."actualAmount" - s."overShort")::float8 AS firmado, (s."startingAmount" + SUM(CASE WHEN e.type = 'PAY_OUT' THEN -e.amount
          ELSE e.amount END) FILTER (WHERE e."localId" LIKE 'srv-%' AND NOT e."posteriorAlCierre"))::float8 AS suma
        FROM "CashDrawerSession" s JOIN "CashDrawerEvent" e ON e."sessionId" = s.id WHERE s.id = ${m.sesion} GROUP BY s.id`
      expect([cierraPrimero, corte.firmado]).toEqual([cierraPrimero, corte.suma])
    }
  })

  it('anotar la visita de quien acaba de pagar no traba a quien ya tiene su cuenta', async () => {
    const m = await mundo()
    const e = await encargo(m, hacer => hacer(abona(300)))
    const { customerId, orders } = await prisma.workOrder.findUniqueOrThrow({ where: { id: e.id }, include: { orders: true } })
    let anota!: Promise<void>
    await mirador.$transaction(
      async tx => {
        await suFila(e)(tx)
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`
        anota = updateCustomerMetrics(customerId, 300, orders[0].id, m.v)
        anota.catch(() => undefined)
        expect(await esperarBloqueado(mirador, { bloqueadoPor: [pid], consulta: /CustomerOrderMetric/ })).not.toBeNull()
        // Lo que pide la base al abrirle otra cuenta, o al guardar el cobro de la terminal, que no se repite si se traba.
        await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE id = ${customerId} FOR KEY SHARE NOWAIT`
      },
      { timeout: 30_000 },
    )
    await anota
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).toMatchObject({ totalVisits: 1, totalSpent: D(300) })
  })
})
