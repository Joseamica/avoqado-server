/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 19: «Devolver paquete» y «Devolver más» (diseño §4.1), por la app real
 * (`app.ts` con sus routers) y con sesión. Cada prueba abre la hoja (el GET) y manda lo que esa hoja vio, como el DASHBOARD.
 * Un rechazo nunca retira clases ni saca dinero (`sinTocar`). En «dos a la vez» el reintento por bloqueo mutuo baja a un intento: si
 * dos operaciones se trabaran, la prueba lo vería en vez de taparlo.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import cuid from 'cuid'
import request from 'supertest'
import { Prisma } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import app from '@/app'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import * as paqueteEnElFolio from '@/services/creditPacks/paqueteEnElFolio'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { NO_SHOW_REFUND_REASON_PREFIX } from '@/services/dashboard/reservation.dashboard.service'
import { closeSession } from '@/services/mobile/cash-drawer.mobile.service'
import { payGiftCardBalanceOnOrder } from '@/services/mobile/order.mobile.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { cashRefundDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { leerFotoConPorOrigen } from '@/services/shared/desgloseAlFirmar'
import { issuePosRefund } from '@/services/storeCredit/storeCreditRefund.service'
import { marcarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { resolveScope } from '@/mcp/scope'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import type { DestinoEfectivo } from '@/services/shared/destinoDelReembolso'
import { retirarPaqueteEnTx, type DecisionDelPaquete, type EstadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { crearCuentaDeMercancia } from '../giftCards/sembrarTarjetasDeRegalo'
import { asentar, elSaldo, enFila, laCuenta, sinReintentoPorInterbloqueo } from './enFila'
import { ILIMITADO, sembrarTienda, type Folio, type Tienda } from './sembrarFolioConPaquete'

jest.setTimeout(180_000)

const D = (n: number | string) => new Prisma.Decimal(n)
const cents = (d: Prisma.Decimal | null) => (d ? d.mul(100).toNumber() : null)

let t: Tienda
let server: Server

beforeAll(async () => {
  t = await sembrarTienda('d18-puerta')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (t) await t.limpiar()
  await prisma.$disconnect()
})
afterEach(() => prisma.venueSettings.deleteMany({ where: { venueId: t.venueId } }))

// ── La hoja del DASHBOARD ───────────────────────────────────────────────────────────────────────────────────────────────────────

const ruta = (f: Folio, en = t) => `/api/v1/dashboard/venues/${en.venueId}/orders/${f.orderId}/credit-packs`

/** Lo que enseña la hoja al abrirse y lo que manda de vuelta. */
async function hoja(f: Folio, linea = f.linea, en = t) {
  const res = await request(server).get(ruta(f, en)).set('Authorization', `Bearer ${en.gerente.token}`)
  expect([res.status, res.body.message]).toEqual([200, undefined])
  const estado = res.body as EstadoDelPaqueteEnElFolio
  const paquete = estado.paquetes.find(p => p.orderItemId === linea)!
  return {
    estado,
    paquete,
    manda: {
      clasesVistas: (paquete.compra?.clases ?? []).map(c => ({ productId: c.productId, restantes: c.restantes })),
      movimientosVistos: paquete.compra?.movimientos ?? 0,
      devolucionesDelFolioVistas: estado.devolucionesDelFolio.map(d => d.refundPaymentId),
    },
  }
}
type Hoja = Awaited<ReturnType<typeof hoja>>

interface Confirmar {
  centavos: number
  destino?: DestinoEfectivo
  cobro?: number
  paymentId?: string
  linea?: string
  llave?: string
  token?: string
  vista?: Hoja
  en?: Tienda
}
/** «Devolver paquete» o «Devolver más»: el POST real con lo que vio la hoja (si no se da, se abre ahora). */
async function devolver(f: Folio, o: Confirmar) {
  const en = o.en ?? t
  const linea = o.linea ?? f.linea
  const vista = o.vista ?? (await hoja(f, linea, en))
  return request(server)
    .post(`${ruta(f, en)}/${linea}/refund`)
    .set('Authorization', `Bearer ${o.token ?? en.gerente.token}`)
    .send({
      idempotencyKey: o.llave ?? randomUUID(),
      paymentId: o.paymentId ?? f.pagos[o.cobro ?? 0].id,
      amountCents: o.centavos,
      destino: o.destino ?? 'MISMO_MEDIO',
      ...vista.manda,
    })
}
const bien = (res: { status: number; body: { refundPaymentId?: string; message?: string; code?: string } }) => {
  expect([res.status, res.body.code, res.body.message]).toEqual([201, undefined, undefined])
  return res.body as { refundPaymentId: string; paquete: EstadoDelPaqueteEnElFolio['paquetes'][number] }
}
const rechazo = (res: { status: number; body: object }, status: number, code: string, resto: object = {}) =>
  expect({ status: res.status, ...res.body }).toMatchObject({ status, code, ...resto })

// ── Lo que quedó en la base ─────────────────────────────────────────────────────────────────────────────────────────────────────

const devoluciones = (f: Folio) =>
  prisma.payment.findMany({ where: { venueId: t.venueId, orderId: f.orderId, type: 'REFUND' }, orderBy: { createdAt: 'asc' }, take: 20 })
const compraDe = (linea: string) => prisma.creditPackPurchase.findUnique({ where: { orderItemId: linea }, include: { itemBalances: true } })
const decisionDe = async (linea: string) => (await compraDe(linea))!.refundDecision as unknown as DecisionDelPaquete
const saldoDe = async (giftCardId: string) => (await prisma.giftCard.findUniqueOrThrow({ where: { id: giftCardId } })).balance.toFixed(2)
const sobreDe = (customerId: string) =>
  prisma.giftCard.findFirst({ where: { venueId: t.venueId, customerId }, orderBy: { createdAt: 'asc' }, include: { activities: true } })

/** Todo lo que un rechazo no puede mover: asientos, acumulado de los cobros, clases, compras, sobres, cajas, casos y absorción. */
async function todo(f: Folio) {
  const venueId = t.venueId
  return {
    asientos: (await devoluciones(f)).map(r => r.id),
    cobros: (await prisma.payment.findMany({ where: { orderId: f.orderId, type: 'REGULAR' }, orderBy: { id: 'asc' }, take: 10 })).map(
      p => p.processorData,
    ),
    compras: await prisma.creditPackPurchase.findMany({
      where: { orderItemId: { in: f.lineas } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        refundDecision: true,
        itemBalances: { orderBy: { id: 'asc' }, select: { remainingQuantity: true } },
      },
      take: 10,
    }),
    clases: await prisma.creditTransaction.count({ where: { creditPackPurchase: { orderItemId: { in: f.lineas } } } }),
    sobres: (
      await prisma.giftCard.findMany({ where: { venueId }, orderBy: { id: 'asc' }, select: { id: true, balance: true }, take: 500 })
    ).map(g => `${g.id}:${g.balance.toFixed(2)}`),
    salidasDeCaja: await prisma.cashDrawerEvent.count({ where: { venueId } }),
    casos: await prisma.moneyAnomaly.findMany({
      where: { venueId },
      orderBy: { id: 'asc' },
      select: { id: true, resolvedAt: true },
      take: 500,
    }),
    absorbido: (await prisma.folioPackAbsorption.findUnique({ where: { orderId: f.orderId } }))?.absorbedCents ?? null,
  }
}
/** Corre `fn` y comprueba que no movió nada. */
async function sinTocar<T>(f: Folio, fn: () => Promise<T>): Promise<T> {
  const antes = await todo(f)
  const r = await fn()
  expect(await todo(f)).toEqual(antes)
  return r
}

// ── Los demás, por sus caminos de siempre ───────────────────────────────────────────────────────────────────────────────────────

let ref = 0
/** La terminal ya devolvió a la tarjeta y avisa, por su escritor de verdad. */
const terminal = (f: Folio, centavos: number, cobro = 0) =>
  recordRefund(
    t.venueId,
    {
      venueId: t.venueId,
      originalPaymentId: f.pagos[cobro].id,
      originalOrderId: f.orderId,
      amount: centavos,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: t.comercioId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-${t.venueId.slice(-8)}-${++ref}`,
      isPartialRefund: true,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: `${t.venueId.slice(-10)}-terminal-${ref}`,
    } as Parameters<typeof recordRefund>[1],
    t.staffId,
  )
/** Una devolución por importe del panel de siempre (sin la puerta). */
const porImporte = (f: Folio, centavos: number, cobro = 0) =>
  issueRefund({ venueId: t.venueId, paymentId: f.pagos[cobro].id, amount: centavos, reason: 'RETURNED_GOODS', staffId: t.staffId })
const usarUnaClase = (f: Folio) => redeemItemManually(t.venueId, f.saldoId!, t.gerente.staffVenueId, 'prueba')
/** Como si ya hubiera pasado «Retirar el paquete» (Task 21): la compra devuelta, sin dinero de por medio. */
const retiradoSinDinero = async (f: Folio, origen: DecisionDelPaquete['origen'] = 'RETIRAR') => {
  await prisma.creditItemBalance.updateMany({ where: { creditPackPurchaseId: f.compraId! }, data: { remainingQuantity: 0 } })
  await prisma.creditPackPurchase.update({
    where: { id: f.compraId! },
    data: {
      status: 'REFUNDED',
      refundDecision: {
        origen,
        staffId: t.staffId,
        at: new Date().toISOString(),
        importeCents: 0,
        clasesRetiradas: [],
        faltanteVistoCents: null,
        devolucionesAlRetirar: (await devoluciones(f)).map(d => d.id),
      },
    },
  })
}
/** «El negocio absorbe» (Task 21): su fila y el caso con los números de ahora. */
const absorber = async (f: Folio, centavos: number) => {
  await prisma.folioPackAbsorption.create({
    data: { venueId: t.venueId, orderId: f.orderId, absorbedCents: centavos, faltanteVistoCents: centavos, staffId: t.staffId },
  })
  await prisma.$transaction(tx =>
    paqueteEnElFolio.recalcularCasoDelPaqueteEnTx(tx, { venueId: t.venueId, orderId: f.orderId, motivo: 'El negocio absorbe' }),
  )
}
/** Una venta de mercancía (sin paquete) cobrada en efectivo. */
async function mercanciaCobrada(pesos: number) {
  const { orderId } = await crearCuentaDeMercancia({ venueId: t.venueId, staffId: t.staffId, total: pesos })
  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D(pesos), remainingBalance: D(0) },
  })
  return t.cobro(orderId, { pesos })
}
const soloSaldo = () => prisma.venueSettings.create({ data: { venueId: t.venueId, storeCreditOnly: true } })
async function sinLlaves<T>(fn: () => Promise<T>): Promise<T> {
  const llave = process.env.GIFT_CARD_HMAC_KEY
  delete process.env.GIFT_CARD_HMAC_KEY
  try {
    return await fn()
  } finally {
    process.env.GIFT_CARD_HMAC_KEY = llave
  }
}
const MAQUINA = () => ({ fundsFlow: 'EXTERNAL_RECORDED' as const, cashMachineRef: `QP-${cuid()}` })
const TRANSFERENCIA = { method: 'BANK_TRANSFER' as const, fundsFlow: 'EXTERNAL_RECORDED' as const }
const abrirCaja = () =>
  prisma.cashDrawerSession.create({
    data: { venueId: t.venueId, openedByStaffId: t.staffId, openedByName: 'Caja', startingAmount: D(5000) },
  })
const clasesDe = (vista: Hoja) => ({ clasesVistas: vista.manda.clasesVistas, movimientosVistos: vista.manda.movimientosVistos })
const cerrarCajas = () => prisma.cashDrawerSession.updateMany({ where: { venueId: t.venueId, status: 'OPEN' }, data: { status: 'CLOSED' } })

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('hz:433063d4:D18 · «Devolver paquete» · por la app real y con sesión', () => {
  it('devuelve $700 en efectivo y retira 7 clases en una transacción, por el POST real; el escritor no responde PACK_MONEY_RESERVED; la nota sale por el renglón del paquete', async () => {
    const f = await t.folio({ shake: true, saldos: [{ total: 10, restantes: 7 }] })
    const vista = await hoja(f)
    expect(vista.paquete.sugeridoCents).toBe(70000)

    const { refundPaymentId, paquete } = bien(await devolver(f, { centavos: 70000, vista }))

    const [r, ...otras] = await devoluciones(f)
    expect(otras).toEqual([])
    expect(r).toMatchObject({ id: refundPaymentId, method: 'CASH', fundsFlow: 'CASH_DRAWER', processedById: t.staffId })
    expect([cents(r.amount), cents(r.tipAmount)]).toEqual([-70000, 0])
    expect(r.processorData).toMatchObject({
      dePaquete: 'PUERTA',
      refundReason: 'RETURNED_GOODS',
      note: 'Devolver paquete',
      refundedItems: [{ orderItemId: f.linea, quantity: 1, amountCents: 70000 }],
    })
    const compra = (await compraDe(f.linea))!
    expect(compra.status).toBe('REFUNDED')
    expect(compra.itemBalances.map(b => b.remainingQuantity)).toEqual([0])
    expect(await decisionDe(f.linea)).toEqual({
      origen: 'PUERTA',
      staffId: t.staffId,
      at: expect.any(String),
      importeCents: 70000,
      clasesRetiradas: [{ productId: t.yoga, cantidad: 7 }],
      faltanteVistoCents: null,
      devolucionesAlRetirar: [],
    })
    expect(await prisma.creditTransaction.findMany({ where: { creditPackPurchaseId: compra.id, type: 'REFUND' }, take: 5 })).toEqual([
      expect.objectContaining({ quantity: -7, createdById: t.gerente.staffVenueId, customerId: compra.customerId }),
    ])
    expect(
      await prisma.activityLog.findFirst({ where: { venueId: t.venueId, action: 'CREDIT_PACK_PURCHASE_REFUNDED', entityId: compra.id } }),
    ).toMatchObject({ staffId: t.staffId, entity: 'CreditPackPurchase', data: { origen: 'PUERTA', orderId: f.orderId, amount: 700 } })
    // La respuesta es ese renglón como lo da el GET, leído después.
    const despues = await hoja(f)
    expect(paquete).toEqual(despues.paquete)
    expect(paquete).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 70000, devolverMas: true })
    expect(despues.estado).toMatchObject({ caso: null, devolucionesDelFolio: [{ refundPaymentId, deLaPuerta: true }] })
  })

  it('la llave del DASHBOARD (crypto.randomUUID) pasa la validación de llaves de issueRefund', async () => {
    const f = await t.folio()
    const llave = randomUUID()
    const { refundPaymentId } = bien(await devolver(f, { centavos: 100000, llave }))
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: refundPaymentId } })).toMatchObject({ idempotencyKey: llave })
  })

  describe('a dónde sale el dinero', () => {
    afterEach(cerrarCajas)

    it.each<[DestinoEfectivo, object, object]>([
      ['MISMO_MEDIO', {}, { method: 'CASH', fundsFlow: 'CASH_DRAWER' }],
      ['GAVETA', { fundsFlow: 'EXTERNAL_RECORDED', cashMachineRef: 'QP-1' }, { method: 'CASH', fundsFlow: 'CASH_DRAWER' }],
      ['EFECTIVO_ESCOGIDO', TRANSFERENCIA, { method: 'CASH', fundsFlow: 'CASH_DRAWER' }],
      ['TRANSFERENCIA', {}, { method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' }],
      ['SALDO_A_FAVOR', {}, { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' }],
    ])('un destino por cada valor de DestinoEfectivo → el refundMethod correcto: %s', async (destino, cobro, fila) => {
      await abrirCaja()
      const f = await t.folio({ cobros: [cobro] })
      const vista = await hoja(f)
      expect(vista.paquete.cobros[0].destinos.map(d => d.destino)).toContain(destino)
      const { refundPaymentId } = bien(await devolver(f, { centavos: 50000, destino, vista }))
      const r = await prisma.payment.findUniqueOrThrow({
        where: { id: refundPaymentId },
        include: { tenderType: { select: { systemKind: true } } },
      })
      expect(r).toMatchObject(fila)
      expect(r.tenderType?.systemKind ?? null).toBe(destino === 'SALDO_A_FAVOR' ? 'STORE_CREDIT' : null)
    })

    it('un destino que ese cobro no tiene → 400, sin retirar', async () => {
      const f = await t.folio({ cobros: [MAQUINA()] })
      const res = await sinTocar(f, () => devolver(f, { centavos: 50000, destino: 'MISMO_MEDIO' }))
      rechazo(res, 400, 'NO_ADMITIDO_EN_ESTA_ENTRADA')
    })

    it('efectivo → salida de caja con la llave de la devolución', async () => {
      const caja = await abrirCaja()
      const f = await t.folio()
      const { refundPaymentId } = bien(await devolver(f, { centavos: 70000 }))
      const salidas = await prisma.cashDrawerEvent.findMany({ where: { sessionId: caja.id, type: 'PAY_OUT' }, take: 5 })
      expect(salidas.map(s => [s.localId, cents(s.amount)])).toEqual([[cashRefundDrawerLocalId(refundPaymentId), 70000]])
    })

    it('saldo a favor va al sobre de la titular del renglón', async () => {
      const titular = await t.clienta()
      const f = await t.folio({ titular })
      const { refundPaymentId } = bien(await devolver(f, { centavos: 70000, destino: 'SALDO_A_FAVOR' }))
      const sobre = (await sobreDe(titular))!
      expect(sobre.balance.toFixed(2)).toBe('700.00')
      expect(sobre.activities).toEqual([expect.objectContaining({ refundPaymentId, type: 'ACTIVATE' })])
      expect(await sobreDe(t.clienteDeLaCuenta)).toBeNull()
    })

    it('primera devolución a saldo a favor en un negocio sin el medio «Saldo a favor» creado → pasa', async () => {
      const otra = await sembrarTienda('d18-puerta-nueva')
      try {
        expect(await prisma.venueTenderType.count({ where: { venueId: otra.venueId, systemKind: 'STORE_CREDIT' } })).toBe(0)
        const f = await otra.folio()
        bien(await devolver(f, { centavos: 100000, destino: 'SALDO_A_FAVOR', en: otra }))
        expect((await compraDe(f.linea))!.status).toBe('REFUNDED')
      } finally {
        await otra.limpiar()
      }
    })

    it('tarjeta de regalo → el saldo vuelve al sobre; sobre desactivado → no retira nada', async () => {
      const tarjeta = await t.tarjeta(2000)
      const f = await t.folio({ tarjeta })
      expect(await saldoDe(tarjeta.id)).toBe('1000.00')
      bien(await devolver(f, { centavos: 70000 }))
      expect(await saldoDe(tarjeta.id)).toBe('1700.00')
      expect((await compraDe(f.linea))!.status).toBe('REFUNDED')

      const muerta = await t.tarjeta(1000)
      const g = await t.folio({ tarjeta: muerta })
      await prisma.giftCard.update({ where: { id: muerta.id }, data: { status: 'DEACTIVATED' } })
      const res = await sinTocar(g, () => devolver(g, { centavos: 70000 }))
      expect(res.status).toBe(409)
      expect(res.body.details).toMatchObject({ motivo: 'SOBRE_DESACTIVADO' })
    })

    it('pagado con una tarjeta de regalo hoy bloqueada (no desactivada) → pasa, como el reverso de hoy', async () => {
      const tarjeta = await t.tarjeta(1000)
      const f = await t.folio({ tarjeta })
      await prisma.giftCard.update({ where: { id: tarjeta.id }, data: { status: 'BLOCKED' } })
      bien(await devolver(f, { centavos: 100000 }))
      expect(await saldoDe(tarjeta.id)).toBe('1000.00')
    })

    it('«Sólo saldo a favor» prendido → sólo saldo a favor, salvo lo pagado con saldo', async () => {
      await soloSaldo()
      const f = await t.folio()
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 70000 })), 400, 'STORE_CREDIT_ONLY')
      bien(await devolver(f, { centavos: 70000, destino: 'SALDO_A_FAVOR' }))

      const tarjeta = await t.tarjeta(1000)
      const g = await t.folio({ tarjeta })
      bien(await devolver(g, { centavos: 100000 }))
      expect(await saldoDe(tarjeta.id)).toBe('1000.00')
    })

    it('sin las llaves del saldo a favor y con «Sólo saldo a favor» guardado → el POST acepta efectivo', async () => {
      await soloSaldo()
      const f = await t.folio()
      bien(await sinLlaves(() => devolver(f, { centavos: 70000 })))
    })

    it('tarjeta de la terminal por el mismo medio → rechaza', async () => {
      const f = await t.folio({ cobros: [t.TARJETA_TPV] })
      const res = await sinTocar(f, () => devolver(f, { centavos: 70000 }))
      rechazo(res, 400, 'NO_ADMITIDO_EN_ESTA_ENTRADA', { details: { dondeIr: ['TPV', 'SALDO_A_FAVOR'] } })
      bien(await devolver(f, { centavos: 70000, destino: 'SALDO_A_FAVOR' }))
    })
  })

  describe('permisos', () => {
    it('sin creditPacks:delete → 403; sin payments:refund → 403', async () => {
      const f = await t.folio()
      const sinBorrar = await t.persona('CASHIER', ['orders:read', 'payments:read', 'payments:refund', 'creditPacks:read'])
      const sinDevolver = await t.persona('WAITER', ['orders:read', 'payments:read', 'creditPacks:read', 'creditPacks:delete'])
      for (const { token } of [sinBorrar, sinDevolver])
        expect((await sinTocar(f, () => devolver(f, { centavos: 70000, token }))).status).toBe(403)
    })

    it('cobro de la máquina de efectivo sin payments:refund-to-cash → 403 REFUND_NEEDS_REFUND_TO_CASH', async () => {
      const { token } = await t.persona('HOST', [
        'orders:read',
        'payments:read',
        'payments:refund',
        'creditPacks:read',
        'creditPacks:delete',
      ])
      await abrirCaja()
      try {
        const f = await t.folio({ cobros: [MAQUINA()] })
        rechazo(await sinTocar(f, () => devolver(f, { centavos: 70000, destino: 'GAVETA', token })), 403, 'REFUND_NEEDS_REFUND_TO_CASH')
        // Escoger «Efectivo» sobre una transferencia pide el mismo permiso; por el mismo medio le basta el suyo.
        const g = await t.folio({ cobros: [TRANSFERENCIA] })
        rechazo(
          await sinTocar(g, () => devolver(g, { centavos: 70000, destino: 'EFECTIVO_ESCOGIDO', token })),
          403,
          'REFUND_NEEDS_REFUND_TO_CASH',
        )
        bien(await devolver(g, { centavos: 70000, token }))
      } finally {
        await cerrarCajas()
      }
    })

    it('el dueño cambia el puesto en medio: los TRES permisos (devolver, retirar y el de efectivo) salen de una sola lectura', async () => {
      const { token } = await t.persona('KITCHEN', ['orders:read'])
      const g = await t.folio({ cobros: [TRANSFERENCIA] })
      const vista = await hoja(g)
      const sinEfectivo = ['orders:read', 'payments:read', 'payments:refund', 'creditPacks:delete']
      const leerFila = prisma.venueRolePermission.findUnique.bind(prisma.venueRolePermission)
      /** Cada lectura del puesto encuentra el puesto siguiente; el último se queda. */
      const conPuestos = async <T>(puestos: string[][], fn: () => Promise<T>) => {
        let lecturas = 0
        const espia = jest.spyOn(prisma.venueRolePermission, 'findUnique').mockImplementation((async (args: never) => {
          const fila = await leerFila(args)
          return fila && { ...fila, exactPermissions: puestos[Math.min(lecturas++, puestos.length - 1)] }
        }) as never)
        try {
          return { res: await fn(), lecturas }
        } finally {
          espia.mockRestore()
        }
      }
      const enEfectivo = () => devolver(g, { centavos: 70000, destino: 'EFECTIVO_ESCOGIDO', token, vista })
      // Primero sin el de efectivo, y cuando se lo dan ya le quitaron los otros dos: nunca tuvo los tres.
      const { res, lecturas } = await conPuestos([sinEfectivo, ['payments:refund-to-cash']], () => sinTocar(g, enEfectivo))
      rechazo(res, 403, 'REFUND_NEEDS_REFUND_TO_CASH')
      expect(lecturas).toBe(1)
      const conLosTres = await conPuestos([[...sinEfectivo, 'payments:refund-to-cash'], []], enEfectivo)
      bien(conLosTres.res)
      expect(conLosTres.lecturas).toBe(1)
    })

    it('sin sesión → 401; el folio de otro negocio → 404; un cuerpo mal hecho → 400', async () => {
      const f = await t.folio()
      const url = `${ruta(f)}/${f.linea}/refund`
      expect((await request(server).post(url).send({})).status).toBe(401)
      const mal = await request(server).post(url).set('Authorization', `Bearer ${t.gerente.token}`).send({ amountCents: 0 })
      expect(mal.status).toBe(400)
      const otra = await sembrarTienda('d18-puerta-ajena')
      try {
        const ajeno = await otra.folio()
        const vista = await hoja(ajeno, ajeno.linea, otra)
        // La gerente de ESTE negocio, en la URL de su negocio, con el folio del otro.
        const res = await request(server)
          .post(`${ruta(ajeno)}/${ajeno.linea}/refund`)
          .set('Authorization', `Bearer ${t.gerente.token}`)
          .send({ idempotencyKey: randomUUID(), paymentId: ajeno.pagos[0].id, amountCents: 100, destino: 'MISMO_MEDIO', ...vista.manda })
        expect([res.status, res.body.message]).toEqual([404, 'Este folio no tiene ese paquete'])
        expect((await compraDe(ajeno.linea))!.status).toBe('ACTIVE')
      } finally {
        await otra.limpiar()
      }
    })
  })

  describe('cuánto cabe', () => {
    it('importe mayor a lo que le queda al cobro elegido (a ese cobro le quedan $600 y se piden $700) → PACK_OVER_LINE con $600, sin retirar', async () => {
      const f = await t.folio({ cobros: [{ pesos: 600 }, { pesos: 400, ...TRANSFERENCIA }] })
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 70000 })), 400, 'PACK_OVER_LINE', {
        message: 'A este paquete sólo le quedan $600.00 por devolver.',
        details: { n: '600.00' },
      })
    })

    it('cobro con propina disponible: $700 de venta en un cobro al que le quedan $600 de venta → PACK_OVER_LINE con $600', async () => {
      const f = await t.folio({ cobros: [{ pesos: 600, tipAmount: D(200) }, { pesos: 400 }] })
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 70000 })), 400, 'PACK_OVER_LINE', { details: { n: '600.00' } })
    })

    it('venta del cobro > lo que le queda de venta → rechaza', async () => {
      // Folio cobrado dos veces: del primero ya salieron $700 por importe.
      const f = await t.folio({ cobros: [{ pesos: 1000 }, { pesos: 1000 }] })
      await porImporte(f, 70000)
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 40000 })), 400, 'PACK_OVER_LINE', { details: { n: '300.00' } })
      bien(await devolver(f, { centavos: 30000 }))
    })

    it('un reembolso sin paquete que pasa de lo que le queda al cobro → el mismo error de hoy', async () => {
      const cobro = await mercanciaCobrada(600)
      await expect(
        issueRefund({ venueId: t.venueId, paymentId: cobro.id, amount: 70000, reason: 'RETURNED_GOODS', staffId: t.staffId }),
      ).rejects.toMatchObject({ statusCode: 400, message: 'No se puede devolver $700.00: de este cobro sólo quedan $600.00 por devolver.' })
    })

    it('$999.99 cobrados → a lo más $999.99', async () => {
      const f = await t.folio({ cobros: [{ pesos: 999.99 }] })
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 100000 })), 400, 'PACK_OVER_LINE', { details: { n: '999.99' } })
      const { paquete } = bien(await devolver(f, { centavos: 99999 }))
      expect(paquete).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 99999, devolverMas: false })
    })

    it('dos paquetes de $1,000, $800 absorbidos y lo justo conservado → devolver $300 de uno da PACK_OTHER_PACK_SHORT con los $200 que sí caben, sin retirar', async () => {
      // Conserva $1,200 y los dos paquetes piden $2,000 − $800. Al retirar uno lo absorbido deja de contar: $900 no alcanzan para el otro.
      const f = await t.folio({ paquetes: 2, cobros: [t.TARJETA_TPV, {}] })
      await terminal(f, 80000)
      await absorber(f, 80000)
      expect((await hoja(f)).estado.caso).toBeNull()
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 30000, cobro: 1 })), 409, 'PACK_OTHER_PACK_SHORT', {
        message: textoDePaquete('PACK_OTHER_PACK_SHORT', { n: '200.00' }),
        details: { n: '200.00' },
      })
      // Con $200 el otro paquete queda respaldado: pasa, y lo absorbido vuelve a 0 con su bitácora.
      bien(await devolver(f, { centavos: 20000, cobro: 1 }))
      expect((await prisma.folioPackAbsorption.findUniqueOrThrow({ where: { orderId: f.orderId } })).absorbedCents).toBe(0)
      expect(
        await prisma.activityLog.findFirst({
          where: { venueId: t.venueId, action: 'CREDIT_PACK_PURCHASE_REFUNDED', entityId: f.compraId! },
        }),
      ).toMatchObject({ staffId: t.staffId, data: { amount: 200, absorbedCleared: 800 } })
      expect((await hoja(f)).estado.caso).toBeNull()
    })

    it('dos paquetes de $1,000, $1,000 devueltos en la terminal y absorbidos → devolver $700 de uno dice que ahora no cabe nada ($0.00)', async () => {
      const f = await t.folio({ paquetes: 2, cobros: [t.TARJETA_TPV, {}] })
      await terminal(f, 100000)
      await absorber(f, 100000)
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 70000, cobro: 1 })), 409, 'PACK_OTHER_PACK_SHORT', {
        message: textoDePaquete('PACK_OTHER_PACK_SHORT', { n: '0.00' }),
        details: { n: '0.00' },
      })
    })
  })

  describe('lo que no se devuelve aquí', () => {
    it('folio sólo abonado → PACK_NOT_PAID y no escribe nada (el abono se devuelve como hoy y vuelve a deberse)', async () => {
      const f = await t.folio({ cobros: [{ pesos: 400 }] })
      for (const centavos of [40000, 100000])
        rechazo(await sinTocar(f, () => devolver(f, { centavos })), 400, 'PACK_NOT_PAID', { message: textoDePaquete('PACK_NOT_PAID') })
      expect((await porImporte(f, 40000)).amount).toBe(400)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).remainingBalance?.toFixed(2)).toBe('1000.00')
    })

    it('regla rota → PACK_RULE_BROKEN, aunque al cobro ya no le quede nada', async () => {
      const f = await t.folio({ shake: true, cobros: [{ ...t.TARJETA_TPV, pesos: 1100 }] })
      await terminal(f, 100000)
      for (const centavos of [10000, 70000])
        rechazo(await sinTocar(f, () => devolver(f, { centavos, destino: 'SALDO_A_FAVOR' })), 409, 'STORE_CREDIT_REJECTED', {
          message: textoDePaquete('PACK_RULE_BROKEN'),
          details: { originalCode: 'PACK_RULE_BROKEN' },
        })
      const g = await t.folio({ shake: true, cobros: [{ ...t.TARJETA_TPV, pesos: 600 }, { pesos: 500 }] })
      await terminal(g, 60000)
      rechazo(await sinTocar(g, () => devolver(g, { centavos: 50000, cobro: 1 })), 409, 'PACK_RULE_BROKEN')
    })

    it('la TPV devuelve $1,000 por importe y el GERENTE retira el paquete con «Retirar el paquete» → no se ofrece «Devolver más» y la ruta da PACK_ALREADY_REFUNDED', async () => {
      const f = await t.folio({ cobros: [t.TARJETA_TPV] })
      await terminal(f, 100000)
      await retiradoSinDinero(f)
      expect((await hoja(f)).paquete).toMatchObject({ estado: 'DEVUELTO', devolverMas: false })
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 100000, destino: 'SALDO_A_FAVOR' })), 409, 'STORE_CREDIT_REJECTED', {
        details: { originalCode: 'PACK_ALREADY_REFUNDED' },
      })
      // Lo mismo con dinero todavía en otro cobro, y si lo retiró un comprobante.
      for (const origen of ['RETIRAR', 'POR_FUERA'] as const) {
        const g = await t.folio()
        await retiradoSinDinero(g, origen)
        rechazo(await sinTocar(g, () => devolver(g, { centavos: 10000 })), 409, 'PACK_ALREADY_REFUNDED')
      }
    })

    it('el cobro no es de ese folio → 404', async () => {
      const f = await t.folio()
      const otro = await t.folio()
      await porImporte(await t.folio({ shake: true }), 10000)
      // Aunque la hoja venga vieja: primero que el cobro sea de esta cuenta.
      const vista = await hoja(f)
      vista.manda.devolucionesDelFolioVistas = ['otra']
      const res = await sinTocar(f, () => devolver(f, { centavos: 100, paymentId: otro.pagos[0].id, vista }))
      expect([res.status, res.body.message]).toEqual([404, 'Este cobro no es de la cuenta del paquete'])
      expect((await sinTocar(f, () => devolver(f, { centavos: 100, paymentId: cuid() }))).status).toBe(404)
      // Y un renglón de otro folio tampoco.
      const ajeno = await request(server)
        .post(`${ruta(f)}/${otro.linea}/refund`)
        .set('Authorization', `Bearer ${t.gerente.token}`)
        .send({
          idempotencyKey: randomUUID(),
          paymentId: f.pagos[0].id,
          amountCents: 100,
          destino: 'MISMO_MEDIO',
          ...(await hoja(f)).manda,
        })
      expect([ajeno.status, ajeno.body.message]).toEqual([404, 'Este folio no tiene ese paquete'])
      expect((await compraDe(otro.linea))!.status).toBe('ACTIVE')
    })

    it('cualquier rechazo del reembolso (sobre de la titular bloqueado, pasaría del tope, titular sin teléfono y sin sobre, la terminal devolviendo ese cobro) → no se retira ninguna clase', async () => {
      const A_SALDO = { centavos: 70000, destino: 'SALDO_A_FAVOR' as const }
      const titular = await t.clienta()
      bien(await devolver(await t.folio({ titular }), A_SALDO))
      const sobre = (await sobreDe(titular))!
      const f = await t.folio({ titular })
      await prisma.giftCard.update({ where: { id: sobre.id }, data: { status: 'BLOCKED' } })
      rechazo(await sinTocar(f, () => devolver(f, A_SALDO)), 422, 'STORE_CREDIT_CARD_BLOCKED')
      await prisma.giftCard.update({ where: { id: sobre.id }, data: { status: 'ACTIVE', balance: D(9900) } })
      rechazo(await sinTocar(f, () => devolver(f, A_SALDO)), 422, 'STORE_CREDIT_OVER_CAP')

      const sinTelefono = await t.folio({ titular: await t.clienta(false) })
      rechazo(await sinTocar(sinTelefono, () => devolver(sinTelefono, A_SALDO)), 400, 'STORE_CREDIT_CUSTOMER_PHONE_REQUIRED')

      const enTerminal = await t.folio({ cobros: [t.TARJETA_TPV] })
      marcarDevolucionEnTerminal(enTerminal.pagos[0].id)
      rechazo(await sinTocar(enTerminal, () => devolver(enTerminal, A_SALDO)), 409, 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS')
      // R14: un intento rechazado no deja su llave: la misma llave, por otro destino, pasa.
      const llave = randomUUID()
      await devolver(sinTelefono, { ...A_SALDO, llave })
      bien(await devolver(sinTelefono, { centavos: 70000, llave }))
    })
  })

  describe('«Devolver más»', () => {
    it('efectivo $600 + transferencia $400 (los dos se cobran en la caja en B1): «Devolver paquete» $600 del efectivo retira las 10 clases; «Devolver más» $400 de la transferencia no retira otra vez; el renglón queda con $1,000 devueltos y 1 unidad', async () => {
      const f = await t.folio({ cobros: [{ pesos: 600 }, { pesos: 400, ...TRANSFERENCIA }] })
      bien(await devolver(f, { centavos: 60000 }))
      const decision = await decisionDe(f.linea)
      expect(decision).toMatchObject({ importeCents: 60000, clasesRetiradas: [{ productId: t.yoga, cantidad: 10 }] })
      const { paquete } = bien(await devolver(f, { centavos: 40000, cobro: 1 }))
      expect(paquete).toMatchObject({ devueltoCents: 100000, devolverMas: false })
      // No retira otra vez: la decisión y los movimientos de clases son los del retiro.
      expect(await decisionDe(f.linea)).toEqual(decision)
      expect(await prisma.creditTransaction.count({ where: { creditPackPurchaseId: f.compraId!, type: 'REFUND' } })).toBe(1)
      const renglones = (await devoluciones(f)).flatMap(r => (r.processorData as any).refundedItems)
      expect(renglones.map((i: any) => [i.orderItemId, i.quantity, i.amountCents])).toEqual([
        [f.linea, 1, 60000],
        [f.linea, 0, 40000],
      ])
    })

    it('shake $100 + paquete $1,000, $600 en efectivo y $500 con tarjeta: «Devolver paquete» $600, la terminal devuelve $400 por importe → «Devolver más» ya no sugiere nada', async () => {
      const f = await t.folio({ shake: true, cobros: [{ pesos: 600 }, { ...t.TARJETA_TPV, pesos: 500 }] })
      bien(await devolver(f, { centavos: 60000 }))
      expect((await hoja(f)).paquete).toMatchObject({ devolverMas: true, sugeridoCents: 40000 })
      await terminal(f, 40000, 1)
      expect((await hoja(f)).paquete).toMatchObject({ devolverMas: true, sugeridoCents: 0, devueltoFueraDespuesDelRetiroCents: 40000 })
    })

    it('«Devolver más» que pasa de lo que le queda al renglón → PACK_OVER_LINE con lo que cabe; al renglón ya no le queda nada → PACK_ALREADY_REFUNDED', async () => {
      const f = await t.folio({ shake: true })
      bien(await devolver(f, { centavos: 60000 }))
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 50000 })), 400, 'PACK_OVER_LINE', { details: { n: '400.00' } })
      bien(await devolver(f, { centavos: 40000 }))
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 10000 })), 409, 'PACK_ALREADY_REFUNDED')
    })

    it('la TPV devuelve $400 mientras el GERENTE tiene abierta «Devolver más» → PACK_NEW_REFUND', async () => {
      const f = await t.folio({ cobros: [{ pesos: 600 }, { ...t.TARJETA_TPV, pesos: 400 }] })
      bien(await devolver(f, { centavos: 30000 }))
      const vista = await hoja(f)
      await terminal(f, 40000, 1)
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 30000, vista })), 409, 'PACK_NEW_REFUND')
    })

    it('reenvío con la misma llave tras perder la respuesta, con un «Devolver más» de por medio → el mismo refundPaymentId y el renglón como está ahora, sin una segunda devolución', async () => {
      const f = await t.folio()
      const llave = randomUUID()
      const vista = await hoja(f)
      const primera = bien(await devolver(f, { centavos: 60000, llave, vista }))
      expect(primera.paquete.devueltoCents).toBe(60000)
      bien(await devolver(f, { centavos: 40000 }))
      const reenvio = bien(await sinTocar(f, () => devolver(f, { centavos: 60000, llave, vista })))
      expect(reenvio.refundPaymentId).toBe(primera.refundPaymentId)
      expect(reenvio.paquete).toMatchObject({ devueltoCents: 100000, devolverMas: false })
      expect(await devoluciones(f)).toHaveLength(2)
      // La misma llave con otros datos no es ese reembolso.
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 50000, llave, vista })), 409, 'IDEMPOTENCY_KEY_REUSED')
    })
  })

  it('una venta con un premio combo ya usado: «Devolver paquete» no regresa el premio del producto que sí se quedó', async () => {
    const f = await t.folio({ shake: true })
    const clienta = t.clienteDeLaCuenta
    const { id: shakeId } = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: f.orderId, creditPackId: null },
      select: { id: true },
    })
    const fila = await prisma.orderDiscount.create({
      data: {
        orderId: f.orderId,
        type: 'FIXED_AMOUNT',
        name: 'Shake y pan',
        value: D(20),
        amount: D(20),
        isManual: true,
        reparto: { v: 1, alcance: 'DIRIGIDO', renglones: { [shakeId]: 2000 }, regalo: true },
      },
    })
    const cartilla = await prisma.stampCard.create({
      data: { customerId: clienta, venueId: t.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
    })
    const premio = await prisma.stampReward.create({
      data: {
        stampCardId: cartilla.id,
        customerId: clienta,
        venueId: t.venueId,
        rewardType: 'FREE_PRODUCT',
        rewardLabel: 'Shake y pan',
        parts: [
          { tipo: 'PRODUCTO', productId: t.yoga, nombre: 'Yoga' },
          { tipo: 'PRODUCTO', productId: t.yoga, nombre: 'Yoga' },
        ],
        status: 'REDEEMED',
        redeemedAt: new Date(),
        orderDiscountId: fila.id,
      },
    })
    try {
      bien(await devolver(f, { centavos: 100000 }))
      expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: premio.id } })).toEqual(premio)
      expect(await prisma.orderDiscount.findUniqueOrThrow({ where: { id: fila.id } })).toEqual(fila)
      expect((await prisma.stampCard.findUniqueOrThrow({ where: { id: cartilla.id } })).stampsEarned).toBe(7)
    } finally {
      await prisma.stampReward.deleteMany({ where: { venueId: t.venueId } })
      await prisma.stampCard.deleteMany({ where: { venueId: t.venueId } })
    }
  })

  it('el corte que cuadra (hz:80ad6cb1:D1): «Devolver paquete» en efectivo sale una vez; «por fuera» sólo resta en la tarjeta y «Retirar» no mueve nada', async () => {
    await prisma.venueSettings.create({ data: { venueId: t.venueId, corteQueCuadraEnabled: true } })
    const caja = await abrirCaja()
    const tarjeta = (pesos: number) => ({ ...t.TARJETA_TPV, pesos })
    const enviar = (url: string, cuerpo: object) =>
      request(server)
        .post(url)
        .set('Authorization', `Bearer ${t.gerente.token}`)
        .send({ idempotencyKey: randomUUID(), ...cuerpo })
    const eventos = () => prisma.cashDrawerEvent.count({ where: { venueId: t.venueId, sessionId: caja.id } })
    const antes = await eventos()

    const enEfectivo = await t.folio()
    const llave = randomUUID()
    const vista = await hoja(enEfectivo)
    // Dos envíos de la misma devolución (respuesta perdida): una sola salida.
    for (let vez = 0; vez < 2; vez++) bien(await devolver(enEfectivo, { centavos: 70000, llave, vista }))
    expect(await eventos()).toBe(antes + 1)

    const porFuera = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const anotada = await enviar(`${ruta(porFuera)}/external-refund`, {
      paymentId: porFuera.pagos[0].id,
      devolucionesDelFolioVistas: [],
      receiptNumber: 'CORTE-1',
      description: null,
      paquetes: [{ orderItemId: porFuera.linea, amountCents: 100000, ...clasesDe(await hoja(porFuera)) }],
      loDemasCents: 0,
      propinaCents: 0,
    })
    expect([anotada.status, anotada.body.message]).toEqual([201, undefined])

    const retirado = await t.folio({ cobros: [tarjeta(1000)] })
    const retiro = await enviar(`${ruta(retirado)}/${retirado.linea}/retire`, {
      ...clasesDe(await hoja(retirado)),
      faltanteVistoCents: null,
    })
    expect([retiro.status, retiro.body]).toEqual([200, { resultado: 'RETIRADO' }])
    expect(await eventos()).toBe(antes + 1)

    await closeSession({ venueId: t.venueId, staffId: t.staffId, staffName: 'Caja', actualAmount: 4300 } as Parameters<
      typeof closeSession
    >[0])
    const firmada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: caja.id } })
    const { porOrigen, metodos } = leerFotoConPorOrigen(firmada.desgloseAlFirmar)!
    // Efectivo: sólo los $700 que salieron. Tarjeta de la terminal: $1,100 − $1,000 por fuera + los $1,000 del que sólo se retiró.
    expect(porOrigen!.map(r => [r.seccion, r.method, r.total])).toEqual([
      ['EFECTIVO', 'CASH', -700],
      ['AVOQADO', 'CREDIT_CARD', 1100],
    ])
    expect(metodos.filter(m => m.method === 'CASH').map(m => m.total)).toEqual([-700])
  })

  describe('las clases que vio el gerente', () => {
    it('la clienta usó una clase mientras → PACK_CLASSES_CHANGED y no escribe nada', async () => {
      const f = await t.folio()
      const vista = await hoja(f)
      await usarUnaClase(f)
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 100000, vista })), 409, 'PACK_CLASSES_CHANGED')
      bien(await devolver(f, { centavos: 90000 }))
      expect((await decisionDe(f.linea)).clasesRetiradas).toEqual([{ productId: t.yoga, cantidad: 9 }])
    })

    it('usó su ilimitado mientras → PACK_CLASSES_CHANGED; la decisión dice «ilimitado» (null), no un número', async () => {
      const f = await t.folio({ saldos: [{ total: ILIMITADO, restantes: ILIMITADO, unlimited: true }] })
      const vista = await hoja(f)
      expect(vista.manda.clasesVistas).toEqual([{ productId: t.yoga, restantes: null }])
      await usarUnaClase(f)
      rechazo(await sinTocar(f, () => devolver(f, { centavos: 100000, vista })), 409, 'PACK_CLASSES_CHANGED')
      bien(await devolver(f, { centavos: 50000 }))
      expect((await compraDe(f.linea))!.itemBalances[0].remainingQuantity).toBe(0)
      expect((await decisionDe(f.linea)).clasesRetiradas).toEqual([{ productId: t.yoga, cantidad: null }])
      // El movimiento de clases sí lleva lo que tenía el saldo, como «Reembolsar compra» hoy.
      expect(
        await prisma.creditTransaction.findFirstOrThrow({ where: { creditPackPurchaseId: f.compraId!, type: 'REFUND' } }),
      ).toMatchObject({
        quantity: -(ILIMITADO - 1),
      })
    })
  })

  describe('un renglón retenido (pagado y sin entregar)', () => {
    const caso = (f: Folio) => prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `order-item:${f.linea}` } })

    it('renglón retenido → compra REFUNDED en 0 y su CREDIT_PACK_LINE_HELD cerrado', async () => {
      const f = await t.folio({ retenido: true })
      expect((await caso(f)).resolvedAt).toBeNull()
      const { paquete } = bien(await devolver(f, { centavos: 100000 }))
      expect(paquete).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 100000 })
      const compra = (await compraDe(f.linea))!
      expect(compra).toMatchObject({
        status: 'REFUNDED',
        creditPackId: t.packId,
        refundDecision: { origen: 'PUERTA', clasesRetiradas: [] },
      })
      expect(compra.itemBalances).toEqual([
        expect.objectContaining({ productId: t.yoga, originalQuantity: 10, remainingQuantity: 0, unlimited: false }),
      ])
      expect(await caso(f)).toMatchObject({ resolvedAt: expect.any(Date), resolvedBy: t.staffId, resolutionKind: 'DEVUELTO' })
    })

    it('renglón retenido cuyo folio se cambió a CLIENTE B → la compra REFUNDED queda a nombre de la titular A', async () => {
      const titular = await t.clienta()
      const f = await t.folio({ retenido: true, titular })
      await prisma.order.update({ where: { id: f.orderId }, data: { customerId: await t.clienta() } })
      bien(await devolver(f, { centavos: 100000, destino: 'SALDO_A_FAVOR' }))
      expect((await compraDe(f.linea))!.customerId).toBe(titular)
      expect((await sobreDe(titular))!.balance.toFixed(2)).toBe('1000.00')
    })

    it('sin titular ni cliente → PACK_NO_TITULAR y nada se escribe', async () => {
      const f = await t.folio({ retenido: true, titular: null, cliente: null })
      for (const destino of ['MISMO_MEDIO', 'SALDO_A_FAVOR'] as const)
        rechazo(await sinTocar(f, () => devolver(f, { centavos: 100000, destino })), 409, 'PACK_NO_TITULAR')
      // Se agrega la clienta al folio, como dice el texto, y ya pasa.
      const quien = await t.clienta()
      await prisma.order.update({ where: { id: f.orderId }, data: { customerId: quien } })
      bien(await devolver(f, { centavos: 100000 }))
      expect((await compraDe(f.linea))!.customerId).toBe(quien)
    })

    it('una foto que no se puede leer no impide devolver el dinero', async () => {
      const f = await t.folio({ retenido: true })
      await prisma.orderItem.update({ where: { id: f.linea }, data: { creditPackSnapshot: { v: 99 } } })
      bien(await devolver(f, { centavos: 100000 }))
      expect(await compraDe(f.linea)).toMatchObject({ status: 'REFUNDED', itemBalances: [] })
    })
  })

  describe('retirarPaqueteEnTx, la única que retira (también para «Retirar el paquete» y «Ya se devolvió por fuera»)', () => {
    const retirar = (f: Folio, origen: DecisionDelPaquete['origen']) =>
      prisma.$transaction(tx =>
        retirarPaqueteEnTx(tx, {
          venueId: t.venueId,
          orderId: f.orderId,
          orderItemId: f.linea,
          origen,
          staffId: t.staffId,
          importeCents: 0,
          clasesVistas: [],
          movimientosVistos: 0,
          faltanteVistoCents: null,
        }),
      )

    it('un renglón sin compra de un folio sin pagar, o anulado que dice PAID → PACK_NOT_PAID: nunca nace una compra REFUNDED ahí', async () => {
      const abonado = await t.folio({ cobros: [{ pesos: 400 }] })
      const anulado = await t.folio({ retenido: true })
      await prisma.order.update({ where: { id: anulado.orderId }, data: { status: 'CANCELLED' } })
      for (const f of [abonado, anulado])
        for (const origen of ['PUERTA', 'RETIRAR', 'POR_FUERA'] as const) {
          await sinTocar(f, () => expect(retirar(f, origen)).rejects.toMatchObject({ statusCode: 400, code: 'PACK_NOT_PAID' }))
          expect(await compraDe(f.linea)).toBeNull()
        }
    })

    it.each([
      ['PUERTA', 'DEVUELTO'],
      ['POR_FUERA', 'DEVUELTO'],
      ['RETIRAR', 'EXPLICADO'],
    ] as const)('el caso del retenido se cierra según si salió dinero: %s → %s', async (origen, resolutionKind) => {
      const f = await t.folio({ retenido: true })
      await retirar(f, origen)
      expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `order-item:${f.linea}` } })).toMatchObject({
        resolvedAt: expect.any(Date),
        resolvedBy: t.staffId,
        resolutionKind,
      })
      expect(await decisionDe(f.linea)).toMatchObject({ origen })
    })
  })

  it('el caso de la cuenta se recalcula una vez, con el asiento ya escrito', async () => {
    const real = paqueteEnElFolio.recalcularCasoDelPaqueteEnTx
    const alRecalcular: number[] = []
    const espia = jest.spyOn(paqueteEnElFolio, 'recalcularCasoDelPaqueteEnTx').mockImplementation(async (tx, p) => {
      alRecalcular.push(await tx.payment.count({ where: { orderId: p.orderId, type: 'REFUND' } }))
      return real(tx, p)
    })
    try {
      const f = await t.folio()
      bien(await devolver(f, { centavos: 70000 }))
      expect(alRecalcular).toEqual([1])
      bien(await devolver(f, { centavos: 30000 }))
      expect(alRecalcular).toEqual([1, 2])
    } finally {
      espia.mockRestore()
    }
  })
})

describe('hz:433063d4:D18 · «issue_refund» del MCP en una cuenta con paquete', () => {
  /** La herramienta real, con la conexión de la gerente. */
  const herramienta = async () => {
    let correr!: (a: object, e: unknown) => Promise<{ content: Array<{ text: string }> }>
    const registrar = (...a: any[]) => {
      if (a[0] === 'issue_refund') correr = a[a.length - 1]
    }
    const scope = await resolveScope(t.gerente.id, t.orgId)
    registerPaymentTools({ tool: registrar } as never, { ...scope, scopes: ['mcp:read', 'mcp:write'] })
    return async (f: Folio, amount: number, o: { confirm?: true; llave?: string } = {}) =>
      JSON.parse(
        (
          await correr(
            {
              venueId: t.venueId,
              paymentId: f.pagos[0].id,
              amount,
              reason: 'accidental_charge',
              idempotencyKey: o.llave ?? randomUUID(),
              // Quien confirma acaba de ver la vista previa: manda las devoluciones que hay (hz:9bf53679:D4).
              ...(o.confirm ? { devolucionesVistas: (await devoluciones(f)).map(d => d.id) } : {}),
              confirm: o.confirm,
            },
            {},
          )
        ).content[0].text,
      )
  }

  it('la vista previa contesta lo mismo que el confirmar: hasta lo que no es del paquete (con la propina que queda), y más → PACK_MONEY_RESERVED', async () => {
    const reembolsar = await herramienta()
    const conPropina = () => t.folio({ shake: true, cobros: [{ pesos: 1100, tipAmount: D(50) }] })
    const reservado = { ok: false, code: 'PACK_MONEY_RESERVED', error: textoDePaquete('PACK_MONEY_RESERVED') }

    // $100 del shake + $50 de propina: nada del paquete.
    const f = await conPropina()
    expect(await reembolsar(f, 150)).toMatchObject({ requiresConfirmation: true, preview: { refundAmount: 150 } })
    const llave = randomUUID()
    const hecho = await reembolsar(f, 150, { confirm: true, llave })
    expect(hecho).toMatchObject({ ok: true, refund: { amount: 150 } })
    // La repetición con la misma llave contesta lo ya escrito, aunque ya no quepa nada.
    expect(await reembolsar(f, 150, { confirm: true, llave })).toMatchObject({ ok: true, refund: { refundId: hecho.refund.refundId } })
    // Y otra devolución ya no cabe: la propina y lo del shake ya salieron.
    expect(await reembolsar(f, 1)).toEqual(reservado)

    const g = await conPropina()
    for (const importe of [150.01, 1100]) {
      expect(await reembolsar(g, importe)).toEqual(reservado)
      expect(await reembolsar(g, importe, { confirm: true })).toEqual(reservado)
    }
    expect(await devoluciones(g)).toHaveLength(0)
  })

  it('hz:3a184f5b:D4: con algo ya devuelto, la vista previa rechaza igual que el confirmar (lo que le queda al cobro y lo del paquete) y no escribe', async () => {
    const reembolsar = await herramienta()
    const igual = async (f: Folio, importe: number) => {
      const antes = await devoluciones(f)
      const previa = await reembolsar(f, importe)
      expect(previa).toMatchObject({ ok: false })
      expect(previa.requiresConfirmation).toBeUndefined()
      expect(await reembolsar(f, importe, { confirm: true })).toEqual(previa)
      expect(await devoluciones(f)).toEqual(antes)
      return previa
    }

    // $1,100 (shake $100 + paquete $1,000) con $40 del shake ya devueltos: caben $60; desde $60.01 es del paquete, y más de $1,060 ya no
    // le queda al cobro.
    const f = await t.folio({ shake: true })
    const llave = randomUUID()
    expect(await reembolsar(f, 40, { confirm: true, llave })).toMatchObject({ ok: true })
    for (const importe of [60.01, 1060]) expect(await igual(f, importe)).toMatchObject({ code: 'PACK_MONEY_RESERVED' })
    expect((await igual(f, 1060.01)).error).toContain('sólo quedan $1060.00')
    expect(await reembolsar(f, 60)).toMatchObject({ requiresConfirmation: true, preview: { payment: { remainingRefundable: 1060 } } })
    // Con la llave de la que ya se hizo, lo dice en vez de volver a anunciarla.
    expect(await reembolsar(f, 40, { llave })).toMatchObject({ ok: false, alreadyRecorded: true })
    expect(await devoluciones(f)).toHaveLength(1)

    // «Devolver paquete» también baja lo que le queda al cobro: sólo el shake.
    const g = await t.folio({ shake: true })
    bien(await devolver(g, { centavos: 100000 }))
    expect((await igual(g, 100.01)).error).toContain('sólo quedan $100.00')
    expect(await reembolsar(g, 100)).toMatchObject({ requiresConfirmation: true, preview: { payment: { remainingRefundable: 100 } } })
    expect(await reembolsar(g, 100, { confirm: true })).toMatchObject({ ok: true })
  })

  it('una cuenta sin paquete: la vista previa de siempre', async () => {
    const reembolsar = await herramienta()
    const f = await t.folio({ paquetes: 0, shake: true })
    expect(await reembolsar(f, 100)).toMatchObject({
      requiresConfirmation: true,
      preview: { refundAmount: 100, saleDeCajonDeEfectivo: true },
    })
  })
})

describe('hz:433063d4:D18 · dos a la vez', () => {
  const RONDAS = 4
  sinReintentoPorInterbloqueo()
  afterEach(cerrarCajas)

  it('GERENTE A y GERENTE B confirman $300 cada uno del mismo cobro de $1,000, con dos llaves (Promise.all) → sale una; la otra PACK_NEW_REFUND y no entra como «Devolver más»', async () => {
    const b = await t.persona()
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const f = await t.folio()
      const vista = await hoja(f)
      const r = await Promise.all([devolver(f, { centavos: 30000, vista }), devolver(f, { centavos: 30000, vista, token: b.token })])
      expect(r.map(x => x.status).sort()).toEqual([201, 409])
      expect(r.find(x => x.status === 409)!.body.code).toBe('PACK_NEW_REFUND')
      expect((await devoluciones(f)).map(d => cents(d.amount))).toEqual([-30000])
    }
    // En fila: las dos ya esperaban la cuenta cuando se soltó.
    const f = await t.folio()
    const vista = await hoja(f)
    const [primera, segunda] = await enFila(laCuenta(f), [
      () => devolver(f, { centavos: 30000, vista }),
      () => devolver(f, { centavos: 30000, vista, token: b.token }),
    ])
    bien(primera)
    rechazo(segunda, 409, 'PACK_NEW_REFUND')
    expect((await devoluciones(f)).map(d => cents(d.amount))).toEqual([-30000])
  })

  it('dos gerentes confirman $700 cada uno del mismo cobro de $1,000 (Promise.all) → el segundo PACK_NEW_REFUND, no PACK_OVER_LINE', async () => {
    const b = await t.persona()
    const f = await t.folio()
    const vista = await hoja(f)
    const [primera, segunda] = await enFila(laCuenta(f), [
      () => devolver(f, { centavos: 70000, vista }),
      () => devolver(f, { centavos: 70000, vista, token: b.token }),
    ])
    bien(primera)
    rechazo(segunda, 409, 'PACK_NEW_REFUND')
    expect(await devoluciones(f)).toHaveLength(1)
  })

  it('la misma llave dos veces A LA VEZ (doble clic con la red lenta) → una sola devolución y las dos respuestas son ella', async () => {
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const f = await t.folio()
      const vista = await hoja(f)
      const llave = randomUUID()
      const [a, b] = await Promise.all([1, 2].map(() => devolver(f, { centavos: 70000, vista, llave })))
      expect(bien(a).refundPaymentId).toBe(bien(b).refundPaymentId)
      expect(await devoluciones(f)).toHaveLength(1)
    }
    // En fila: ninguna de las dos vio escrita a la otra al llegar; la segunda la reconoce ya bajo el candado.
    const f = await t.folio()
    const vista = await hoja(f)
    const llave = randomUUID()
    const enviar = () => devolver(f, { centavos: 70000, vista, llave })
    const [a, b] = await enFila(laCuenta(f), [enviar, enviar])
    expect(bien(a).refundPaymentId).toBe(bien(b).refundPaymentId)
    expect(await devoluciones(f)).toHaveLength(1)
  })

  it('una devolución de la TPV que espera el candado de la cuenta mientras se retira (Promise.all) → cuenta en devueltoFueraDespuesDelRetiroCents', async () => {
    const f = await t.folio({ shake: true, cobros: [{ pesos: 700 }, { ...t.TARJETA_TPV, pesos: 400 }] })
    const vista = await hoja(f)
    const [puerta] = await enFila(laCuenta(f), [() => devolver(f, { centavos: 70000, vista }), () => terminal(f, 30000, 1)])
    bien(puerta)
    expect((await decisionDe(f.linea)).devolucionesAlRetirar).toEqual([])
    expect((await hoja(f)).paquete.devueltoFueraDespuesDelRetiroCents).toBe(30000)
  })

  it('la TPV y la puerta a la vez, sin orden (Promise.all) → ninguna se traba: la puerta pasa o avisa que hubo otra devolución', async () => {
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const f = await t.folio({ shake: true, cobros: [{ pesos: 700 }, { ...t.TARJETA_TPV, pesos: 400 }] })
      const vista = await hoja(f)
      const [puerta, tpv] = await Promise.all([devolver(f, { centavos: 70000, vista }), asentar(terminal(f, 10000, 1))])
      expect(tpv).toEqual({ ok: true, error: null })
      if (puerta.status !== 201) rechazo(puerta, 409, 'PACK_NEW_REFUND')
      expect(await devoluciones(f)).toHaveLength(puerta.status === 201 ? 2 : 1)
    }
    // En fila, con la TPV primero (la puerta primero es la prueba de arriba): la puerta la ve al tomar la cuenta.
    const f = await t.folio({ shake: true, cobros: [{ pesos: 700 }, { ...t.TARJETA_TPV, pesos: 400 }] })
    const vista = await hoja(f)
    const [tpv, puerta] = await enFila(laCuenta(f), [() => asentar(terminal(f, 10000, 1)), () => devolver(f, { centavos: 70000, vista })])
    expect(tpv).toEqual({ ok: true, error: null })
    rechazo(puerta, 409, 'PACK_NEW_REFUND')
    expect((await compraDe(f.linea))!.status).toBe('ACTIVE')
    expect((await devoluciones(f)).map(d => cents(d.amount))).toEqual([-10000])
  })

  /** Una reserva de la titular y su canje de verdad, en su propia transacción. */
  async function reservar(titular: string) {
    const startsAt = new Date(Date.now() + 48 * 3_600_000)
    const endsAt = new Date(startsAt.getTime() + 3_600_000)
    return prisma.reservation.create({
      data: {
        venueId: t.venueId,
        confirmationCode: cuid(),
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        customerId: titular,
        productId: t.yoga,
      },
    })
  }
  const canjeDe = (f: Folio, titular: string, r: { id: string; confirmationCode: string }) => () =>
    asentar(
      withDeadlockRetry(
        tx =>
          redeemCreditsForReservation(tx, {
            venueId: t.venueId,
            reservationId: r.id,
            confirmationCode: r.confirmationCode,
            balanceIds: [f.saldoId!],
            creditsPerBalance: 1,
            customerId: titular,
          }),
        { etiqueta: 'prueba-canje', timeout: 20_000 },
      ),
    )
  const canje = async (f: Folio, titular: string) => canjeDe(f, titular, await reservar(titular))
  /** Gana una y la otra ve el cambio; nunca las dos. */
  async function ganaUna(f: Folio, puerta: { status: number; body: any }, uso: Awaited<ReturnType<typeof asentar>>) {
    const compra = (await compraDe(f.linea))!
    if (puerta.status === 201) {
      expect(uso.ok).toBe(false)
      expect(uso.error!.message).toMatch(/ya no están activos|No alcanza|no te alcanza|Solo te quedan|Sólo te quedan|crédito/i)
      expect(compra).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    } else {
      rechazo(puerta, 409, 'PACK_CLASSES_CHANGED')
      expect(uso).toEqual({ ok: true, error: null })
      expect(compra).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 9 }] })
      expect(await devoluciones(f)).toHaveLength(0)
    }
  }

  it('canje de una clase al mismo tiempo que la puerta (Promise.all) → no se trancan; gana una y la otra ve el cambio', async () => {
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const titular = await t.clienta()
      const f = await t.folio({ titular })
      const [vista, canjear] = [await hoja(f), await canje(f, titular)]
      const [puerta, uso] = await Promise.all([devolver(f, { centavos: 70000, vista }), canjear()])
      await ganaUna(f, puerta, uso)
    }
    // Y en fila, con cada una primero: los dos desenlaces pasan de verdad.
    for (const primeroLaPuerta of [true, false]) {
      const titular = await t.clienta()
      const f = await t.folio({ titular })
      const [vista, canjear] = [await hoja(f), await canje(f, titular)]
      const laPuerta = () => devolver(f, { centavos: 70000, vista })
      const r = await enFila(elSaldo(f.saldoId), primeroLaPuerta ? [laPuerta, canjear] : [canjear, laPuerta])
      const [puerta, uso] = primeroLaPuerta ? r : [r[1], r[0]]
      expect(puerta.status).toBe(primeroLaPuerta ? 201 : 409)
      await ganaUna(f, puerta, uso)
    }
  })

  it('«Sí llegó» de una cita pagada con ese paquete mientras la puerta lo devuelve → no se trancan; gana una y la otra ve el cambio', async () => {
    for (const primeroLaPuerta of [true, false]) {
      const titular = await t.clienta()
      const f = await t.folio({ titular })
      const cita = await reservar(titular)
      expect(await canjeDe(f, titular, cita)()).toEqual({ ok: true, error: null })
      await prisma.reservation.update({ where: { id: cita.id }, data: { status: 'NO_SHOW' } })
      await refundCreditsForReservation({
        venueId: t.venueId,
        reservationId: cita.id,
        startsAt: cita.startsAt,
        policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
        reasonPrefix: NO_SHOW_REFUND_REASON_PREFIX,
      })
      const vista = await hoja(f)
      const laPuerta = () => devolver(f, { centavos: 70000, vista })
      const siLlego = () =>
        prisma.$transaction(
          tx =>
            undoNoShow(tx, {
              reservationId: cita.id,
              venueId: t.venueId,
              actor: { type: 'HUMAN', staffId: t.staffId },
              source: 'DASHBOARD',
              now: new Date(),
            }),
          { timeout: 20_000 },
        )
      const r = await enFila(elSaldo(f.saldoId), primeroLaPuerta ? [laPuerta, siLlego] : [siLlego, laPuerta])
      const [puerta, correccion] = primeroLaPuerta ? r : [r[1], r[0]]
      expect(correccion.outcome).toBe('UNDONE')
      if (primeroLaPuerta) {
        expect(puerta.status).toBe(201)
        expect(correccion.plan).toMatchObject({ creditToReconsume: 0, pending: ['CREDIT_NOT_RECONSUMED'] })
        expect(await compraDe(f.linea)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
      } else {
        rechazo(puerta, 409, 'PACK_CLASSES_CHANGED')
        expect(correccion.plan).toMatchObject({ creditToReconsume: 1, pending: [] })
        expect(await compraDe(f.linea)).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 9 }] })
        expect(await devoluciones(f)).toHaveLength(0)
      }
    }
  })

  it('un canje que empezó antes de abrir la hoja y se confirmó después (createdAt anterior) → PACK_CLASSES_CHANGED, también de un ilimitado', async () => {
    for (const saldos of [[{ total: 10, restantes: 10 }], [{ total: ILIMITADO, restantes: ILIMITADO, unlimited: true }]]) {
      const f = await t.folio({ saldos })
      let vista!: Hoja
      const [res] = await enFila(
        async tx => {
          await tx.creditItemBalance.update({ where: { id: f.saldoId! }, data: { remainingQuantity: { decrement: 1 } } })
          await tx.creditTransaction.create({
            data: {
              venueId: t.venueId,
              customerId: (await compraDe(f.linea))!.customerId,
              creditPackPurchaseId: f.compraId!,
              creditItemBalanceId: f.saldoId!,
              type: 'REDEEM',
              quantity: -1,
              createdAt: new Date(Date.now() - 60_000),
            },
          })
          vista = await hoja(f) // todavía no lo ve
        },
        [() => devolver(f, { centavos: 100000, vista })],
      )
      expect(vista.manda.movimientosVistos).toBe(1)
      rechazo(res, 409, 'PACK_CLASSES_CHANGED')
      expect((await compraDe(f.linea))!.status).toBe('ACTIVE')
      expect(await devoluciones(f)).toHaveLength(0)
    }
  })

  it('dos gerentes devuelven a la vez a saldo a favor de la misma titular dos folios con paquete pagados en efectivo (Promise.all) → las dos terminan, ninguna se traba', async () => {
    const b = await t.persona()
    const alSobre = async (correr: (f: Folio, llamadas: [() => Promise<any>, () => Promise<any>]) => Promise<any[]>) => {
      const titular = await t.clienta()
      const [f, g] = [await t.folio({ titular }), await t.folio({ titular })]
      const [vf, vg] = [await hoja(f), await hoja(g)]
      const r = await correr(f, [
        () => devolver(f, { centavos: 70000, destino: 'SALDO_A_FAVOR', vista: vf }),
        () => devolver(g, { centavos: 50000, destino: 'SALDO_A_FAVOR', vista: vg, token: b.token }),
      ])
      r.forEach(bien)
      expect(await prisma.giftCard.count({ where: { venueId: t.venueId, customerId: titular } })).toBe(1)
      expect((await sobreDe(titular))!.balance.toFixed(2)).toBe('1200.00')
    }
    for (let ronda = 0; ronda < RONDAS; ronda++) await alSobre((_f, llamadas) => Promise.all(llamadas.map(l => l())))
    // En fila: la primera ya tiene lo de la titular y espera un saldo de clases; la otra la espera a ella.
    await alSobre((f, llamadas) => enFila(elSaldo(f.saldoId), llamadas))
  })

  it('reembolso del POS a saldo a favor de la misma clienta mientras la puerta le abona a su saldo (Promise.all) → las dos terminan', async () => {
    const alSobre = async (correr: (f: Folio, llamadas: [() => Promise<any>, () => Promise<any>]) => Promise<any[]>) => {
      const titular = await t.clienta()
      const f = await t.folio({ titular })
      const cobro = await mercanciaCobrada(300)
      const vista = await hoja(f)
      const [puerta, pos] = await correr(f, [
        () => devolver(f, { centavos: 70000, destino: 'SALDO_A_FAVOR', vista }),
        () =>
          asentar(
            issuePosRefund({
              venueId: t.venueId,
              paymentId: cobro.id,
              amount: 30000,
              reason: 'RETURNED_GOODS',
              staffId: t.staffId,
              refundMethod: 'STORE_CREDIT',
              customerId: titular,
              idempotencyKey: `pos-${randomUUID()}`,
            }),
          ),
      ])
      bien(puerta)
      expect(pos).toEqual({ ok: true, error: null })
      expect((await sobreDe(titular))!.balance.toFixed(2)).toBe('1000.00')
    }
    for (let ronda = 0; ronda < RONDAS; ronda++) await alSobre((_f, llamadas) => Promise.all(llamadas.map(l => l())))
    // En fila: la puerta ya tiene lo de la titular; el POS la espera.
    await alSobre((f, llamadas) => enFila(elSaldo(f.saldoId), llamadas))
  })

  /** Otra caja cobra $200 de mercancía con esa tarjeta, por el cobro con saldo de verdad. */
  const cobrarConTarjeta = async (codigo: string) => {
    const { orderId } = await crearCuentaDeMercancia({ venueId: t.venueId, staffId: t.staffId, total: 200 })
    return () =>
      asentar(
        payGiftCardBalanceOnOrder(t.venueId, orderId, {
          idempotencyKey: `otra-caja-${cuid()}`,
          proof: { kind: 'CODE', code: codigo },
          amount: D(200),
          tip: D(0),
          staffId: t.staffId,
          deviceId: null,
        }),
      )
  }

  it('devolver a una tarjeta de regalo mientras otra caja cobra con ese sobre (Promise.all) → las dos terminan, ninguna se traba', async () => {
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const tarjeta = await t.tarjeta(1500)
      const f = await t.folio({ tarjeta })
      const [vista, cobrar] = [await hoja(f), await cobrarConTarjeta(tarjeta.codigo)]
      const [puerta, cobro] = await Promise.all([devolver(f, { centavos: 70000, vista }), cobrar()])
      bien(puerta)
      expect(cobro).toEqual({ ok: true, error: null })
      expect(await saldoDe(tarjeta.id)).toBe('1000.00')
    }
    // En fila: la puerta ya tiene la tarjeta y espera un saldo de clases; el cobro de la otra caja espera la tarjeta.
    const tarjeta = await t.tarjeta(1500)
    const f = await t.folio({ tarjeta })
    const [vista, cobrar] = [await hoja(f), await cobrarConTarjeta(tarjeta.codigo)]
    const [puerta, cobro] = await enFila(elSaldo(f.saldoId), [() => devolver(f, { centavos: 70000, vista }), cobrar])
    bien(puerta)
    expect(cobro).toEqual({ ok: true, error: null })
    expect(await saldoDe(tarjeta.id)).toBe('1000.00')
  })

  it('devolver a la tarjeta de regalo con que se pagó el paquete mientras otra caja canjea una clase del mismo paquete y cobra con ese sobre (Promise.all) → no se trancan', async () => {
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const tarjeta = await t.tarjeta(1500)
      const titular = await t.clienta()
      const f = await t.folio({ tarjeta, titular })
      const [vista, canjear, cobrar] = [await hoja(f), await canje(f, titular), await cobrarConTarjeta(tarjeta.codigo)]
      const [puerta, uso, cobro] = await Promise.all([devolver(f, { centavos: 70000, vista }), canjear(), cobrar()])
      await ganaUna(f, puerta, uso)
      expect(cobro).toEqual({ ok: true, error: null })
      expect(await saldoDe(tarjeta.id)).toBe(puerta.status === 201 ? '1000.00' : '300.00')
    }
    // En fila: la puerta tiene la tarjeta y espera el saldo de clases; el canje espera ese saldo y el cobro, la tarjeta.
    const tarjeta = await t.tarjeta(1500)
    const titular = await t.clienta()
    const f = await t.folio({ tarjeta, titular })
    const [vista, canjear, cobrar] = [await hoja(f), await canje(f, titular), await cobrarConTarjeta(tarjeta.codigo)]
    const [puerta, uso, cobro] = await enFila(elSaldo(f.saldoId), [() => devolver(f, { centavos: 70000, vista }), canjear, cobrar])
    bien(puerta)
    await ganaUna(f, puerta, uso)
    expect(cobro).toEqual({ ok: true, error: null })
    expect(await saldoDe(tarjeta.id)).toBe('1000.00')
  })

  it('devolución de un cobro de la máquina de efectivo mientras la CAJERA cierra esa caja (Promise.all) → las dos terminan, ninguna se traba', async () => {
    const cerrar = (sessionId: string) => () =>
      asentar(closeSession({ venueId: t.venueId, staffId: t.staffId, staffName: 'Caja', actualAmount: 4300, sessionId }))
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const caja = await abrirCaja()
      const f = await t.folio({ cobros: [MAQUINA()] })
      const vista = await hoja(f)
      const [puerta, cierre] = await Promise.all([devolver(f, { centavos: 70000, destino: 'GAVETA', vista }), cerrar(caja.id)()])
      expect(cierre).toEqual({ ok: true, error: null })
      if (puerta.status !== 201) {
        rechazo(puerta, 409, 'CASH_DRAWER_NOT_OPEN')
        expect((await compraDe(f.linea))!.status).toBe('ACTIVE')
      }
    }
    // En fila: la puerta ya tiene la caja y espera un saldo de clases; el cierre la espera a ella y firma con su salida ya anotada.
    const caja = await abrirCaja()
    const f = await t.folio({ cobros: [MAQUINA()] })
    const vista = await hoja(f)
    const [puerta, cierre] = await enFila(elSaldo(f.saldoId), [
      () => devolver(f, { centavos: 70000, destino: 'GAVETA', vista }),
      cerrar(caja.id),
    ])
    bien(puerta)
    expect(cierre).toEqual({ ok: true, error: null })
    expect(await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: caja.id } })).toMatchObject({
      status: 'CLOSED',
      overShort: D(0),
    })
  })
})
