/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 21: «Retirar el paquete», «El negocio absorbe» y «Entendido» (diseño §4.2),
 * por la app real (`app.ts` con sus routers) y con sesión. Cada prueba abre el folio (el GET) y manda lo que ese folio enseñó, como el
 * DASHBOARD. Ninguno de los tres mueve dinero, y un rechazo no escribe nada (`sinTocar`), tampoco su llave. En «a la vez» el reintento por
 * bloqueo mutuo baja a un intento: si dos operaciones se trabaran, la prueba lo vería en vez de taparlo.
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
// El arnés apaga `logAction`; aquí la bitácora de «Entendido» se comprueba.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import app from '@/app'
import { defaults as nocheReal, GiftCardReconciliationJob } from '@/jobs/giftCardReconciliation.job'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { entregarPaquetesSiProcedeEnTx, MOTIVO_CON_DESCUENTO, MOTIVO_SIN_DINERO } from '@/services/creditPacks/entregaDelFolio'
import { textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { llaveDelCasoDelPaquete } from '@/services/creditPacks/paqueteEnElFolio'
import type { DecisionDelPaquete, EstadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { redeemItemManually, updateCreditPack } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import {
  CASOS_POR_CORRIDA,
  abrirCasosDelVigilante,
  revisarCasosVencidosDelPaquete,
  type CandidatoDelVigilante,
} from '@/services/moneyCases/casosDelVigilante'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { asentar, elSaldo, enFila, laCuenta, sinReintentoPorInterbloqueo } from './enFila'
import { ILIMITADO, sembrarTienda, type DatosDelCobro, type Folio, type Tienda } from './sembrarFolioConPaquete'

jest.setTimeout(180_000)

const D = (n: number | string) => new Prisma.Decimal(n)

let t: Tienda
let server: Server

beforeAll(async () => {
  t = await sembrarTienda('d18-caso')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (t) {
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: t.orgId } })
    await t.limpiar()
  }
  await prisma.$disconnect()
})

// ── El folio en el DASHBOARD ────────────────────────────────────────────────────────────────────────────────────────────────────

const ruta = (f: Folio, en = t) => `/api/v1/dashboard/venues/${en.venueId}/orders/${f.orderId}/credit-packs`
const post = (url: string, cuerpo: object, token = t.gerente.token) =>
  request(server).post(url).set('Authorization', `Bearer ${token}`).send(cuerpo)

/** Lo que enseña el folio al abrirse. */
async function abrir(f: Folio): Promise<EstadoDelPaqueteEnElFolio> {
  const res = await request(server).get(ruta(f)).set('Authorization', `Bearer ${t.gerente.token}`)
  expect([res.status, res.body.message]).toEqual([200, undefined])
  return res.body
}
interface Tocar {
  vista?: EstadoDelPaqueteEnElFolio
  llave?: string
  token?: string
  linea?: string
  /** `true` = desde el caso, con el faltante que enseñaba. Sin más, desde el renglón. */
  delCaso?: boolean
}
/** «Retirar el paquete», con las clases que vio. */
async function retirar(f: Folio, o: Tocar = {}) {
  const linea = o.linea ?? f.linea
  const vista = o.vista ?? (await abrir(f))
  const { compra } = vista.paquetes.find(p => p.orderItemId === linea)!
  return post(
    `${ruta(f)}/${linea}/retire`,
    {
      idempotencyKey: o.llave ?? randomUUID(),
      clasesVistas: (compra?.clases ?? []).map(c => ({ productId: c.productId, restantes: c.restantes })),
      movimientosVistos: compra?.movimientos ?? 0,
      faltanteVistoCents: o.delCaso ? vista.caso!.faltanteCents : null,
    },
    o.token,
  )
}
/** «El negocio absorbe», con el faltante que enseñaba el caso. */
async function absorber(f: Folio, o: Tocar = {}) {
  const vista = o.vista ?? (await abrir(f))
  return post(`${ruta(f)}/absorb`, { idempotencyKey: o.llave ?? randomUUID(), faltanteVistoCents: vista.caso!.faltanteCents }, o.token)
}
const contesta = (res: { status: number; body: object }, resultado: string) => expect([res.status, res.body]).toEqual([200, { resultado }])
const rechazo = (res: { status: number; body: object }, status: number, code: string, resto: object = {}) =>
  expect({ status: res.status, ...res.body }).toMatchObject({ status, code, ...resto })

// ── Lo que quedó en la base ─────────────────────────────────────────────────────────────────────────────────────────────────────

const compraDe = (linea: string) => prisma.creditPackPurchase.findUnique({ where: { orderItemId: linea }, include: { itemBalances: true } })
const decisionDe = async (linea: string) => (await compraDe(linea))!.refundDecision as unknown as DecisionDelPaquete
const casoDe = (f: Folio) => prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llaveDelCasoDelPaquete(f.orderId) } })
const absorcionDe = (f: Folio) => prisma.folioPackAbsorption.findUnique({ where: { orderId: f.orderId } })
const avisosDe = (f: Folio) => prisma.folioPackNotice.findMany({ where: { orderId: f.orderId }, orderBy: { createdAt: 'asc' }, take: 10 })
const bitacora = (entityId: string, action: string) =>
  prisma.activityLog.findMany({ where: { venueId: t.venueId, entityId, action }, orderBy: { createdAt: 'asc' }, take: 10 })

/** Todo lo que un rechazo no puede mover: dinero, clases, compras, caso, absorción, avisos, bitácora y llaves. */
async function todo(f: Folio) {
  return {
    cobros: await prisma.payment.findMany({
      where: { orderId: f.orderId },
      orderBy: { id: 'asc' },
      select: { id: true, amount: true, processorData: true },
      take: 20,
    }),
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
    caso: await casoDe(f),
    absorcion: await absorcionDe(f),
    avisos: await avisosDe(f),
    bitacora: await prisma.activityLog.count({
      where: { venueId: t.venueId, action: { in: ['CREDIT_PACK_PURCHASE_REFUNDED', 'CREDIT_PACK_SHORTFALL_ABSORBED'] } },
    }),
    llaves: await prisma.idempotencyRequest.count({ where: { organizationId: t.orgId } }),
  }
}
/** Corre `fn` y comprueba que no movió nada. */
async function sinTocar<T>(f: Folio, fn: () => Promise<T>): Promise<T> {
  const antes = await todo(f)
  const r = await fn()
  expect(await todo(f)).toEqual(antes)
  return r
}
/** Ninguno de los tres botones mueve dinero: `fn` no agrega ni toca un cobro o una devolución. */
async function sinDinero<T>(f: Folio, fn: () => Promise<T>): Promise<T> {
  const antes = (await todo(f)).cobros
  const r = await fn()
  expect((await todo(f)).cobros).toEqual(antes)
  return r
}

// ── Los demás, por sus caminos de siempre ───────────────────────────────────────────────────────────────────────────────────────

const tarjeta = (pesos: number): DatosDelCobro => ({ ...t.TARJETA_TPV, pesos })
let ref = 0
/** La terminal ya devolvió a la tarjeta y avisa, por su escritor de verdad: así nacen el caso y el aviso. */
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
const usarUnaClase = (f: Folio) => redeemItemManually(t.venueId, f.saldoId!, t.gerente.staffVenueId, 'prueba')

/** El folio del diseño: paquete + shake pagados con tarjeta y la terminal devolvió $1,000. Conserva $100, al paquete le faltan $900. */
async function conCaso(o: Parameters<Tienda['folio']>[0] = {}) {
  const f = await t.folio({ shake: true, cobros: [tarjeta(1100)], ...o })
  await terminal(f, 100000)
  expect((await casoDe(f))!).toMatchObject({ resolvedAt: null, amount: D(900) })
  return f
}
/** El caso ya llevaba días abierto y escalado. */
const envejecer = async (f: Folio) =>
  prisma.moneyAnomaly.update({
    where: { id: (await casoDe(f))!.id },
    data: { dueAt: new Date('2026-01-02T00:00:00Z'), escalatedAt: new Date('2026-01-03T00:00:00Z') },
  })

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('hz:433063d4:D18 · «Retirar el paquete» · por la app real y con sesión', () => {
  it('retirar desde el caso cierra el caso; lo usado se queda usado', async () => {
    const f = await conCaso()
    for (let i = 0; i < 3; i++) await usarUnaClase(f)
    contesta(await sinDinero(f, () => retirar(f, { delCaso: true })), 'RETIRADO')

    const compra = (await compraDe(f.linea))!
    expect(compra).toMatchObject({ status: 'REFUNDED', itemBalances: [{ originalQuantity: 10, remainingQuantity: 0 }] })
    expect(await decisionDe(f.linea)).toMatchObject({
      origen: 'RETIRAR',
      staffId: t.staffId,
      importeCents: 0,
      clasesRetiradas: [{ productId: t.yoga, cantidad: 7 }],
      faltanteVistoCents: 90000,
    })
    const movimientos = await prisma.creditTransaction.findMany({
      where: { creditPackPurchaseId: compra.id },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, reason: true },
      take: 10,
    })
    expect(movimientos.filter(m => m.type === 'REDEEM')).toHaveLength(3)
    expect(movimientos.filter(m => m.type === 'REFUND')).toEqual([{ type: 'REFUND', quantity: -7, reason: 'Retirar el paquete' }])
    expect(await casoDe(f)).toMatchObject({
      resolvedAt: expect.any(Date),
      resolvedBy: t.staffId,
      resolutionKind: 'EXPLICADO',
      resolution: 'Retirar el paquete',
    })
    expect(await bitacora(compra.id, 'CREDIT_PACK_PURCHASE_REFUNDED')).toMatchObject([{ staffId: t.staffId, data: { origen: 'RETIRAR' } }])
    expect(await abrir(f)).toMatchObject({ caso: null, paquetes: [{ estado: 'DEVUELTO', devueltoCents: 0, devolverMas: false }] })
  })

  it('retirar desde el renglón también cierra el caso en la misma tx', async () => {
    const f = await conCaso()
    contesta(await sinDinero(f, () => retirar(f)), 'RETIRADO')
    expect((await decisionDe(f.linea)).faltanteVistoCents).toBeNull()
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
    // La misma transacción de la base escribió la compra, el caso y la llave.
    const [{ compra, caso, llave }] = await prisma.$queryRaw<Array<{ compra: string; caso: string; llave: string }>>`
      SELECT (SELECT xmin::text FROM "CreditPackPurchase" WHERE id = ${f.compraId}) AS compra,
             (SELECT xmin::text FROM "MoneyAnomaly" WHERE "stripeEventId" = ${llaveDelCasoDelPaquete(f.orderId)}) AS caso,
             (SELECT xmin::text FROM "IdempotencyRequest" WHERE endpoint LIKE ${`%${f.linea}/retire`}) AS llave`
    expect([caso, llave]).toEqual([compra, compra])
  })

  it('dos paquetes, retirar uno → el caso sigue abierto con el faltante nuevo', async () => {
    const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
    await terminal(f, 150000) // conserva $500 y los dos piden $2,000
    const antes = (await casoDe(f))!
    expect(antes.amount).toEqual(D(1500))
    contesta(await retirar(f, { delCaso: true }), 'RETIRADO')
    const { id, amount, resolvedAt, dueAt } = (await casoDe(f))!
    expect({ id, amount, resolvedAt, dueAt }).toEqual({ id: antes.id, amount: D(500), resolvedAt: null, dueAt: antes.dueAt })
    expect((await compraDe(f.lineas[1]))!.status).toBe('ACTIVE')
    expect((await abrir(f)).caso).toMatchObject({ faltanteCents: 50000, pideCents: 100000 })
    // El otro, con el faltante nuevo, lo cierra.
    contesta(await retirar(f, { linea: f.lineas[1], delCaso: true }), 'RETIRADO')
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
  })

  it('un folio sin caso también se retira desde su renglón, y no nace un caso', async () => {
    const f = await t.folio()
    contesta(await sinDinero(f, () => retirar(f)), 'RETIRADO')
    expect((await compraDe(f.linea))!.status).toBe('REFUNDED')
    expect(await casoDe(f)).toBeNull()
  })

  it('retirar un ilimitado deja sus saldos en 0', async () => {
    const f = await t.folio({ saldos: [{ total: ILIMITADO, restantes: ILIMITADO - 2, unlimited: true }] })
    contesta(await retirar(f), 'RETIRADO')
    expect(await compraDe(f.linea)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    expect((await decisionDe(f.linea)).clasesRetiradas).toEqual([{ productId: t.yoga, cantidad: null }])
  })

  it('renglón retenido → compra REFUNDED en 0 y HELD cerrado', async () => {
    const f = await t.folio({ retenido: true })
    contesta(await sinDinero(f, () => retirar(f)), 'RETIRADO')
    expect(await compraDe(f.linea)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `order-item:${f.linea}` } })).toMatchObject({
      resolvedAt: expect.any(Date),
      resolvedBy: t.staffId,
      resolutionKind: 'EXPLICADO',
    })
  })

  it('folio sólo abonado → PACK_NOT_PAID', async () => {
    const f = await t.folio({ cobros: [{ pesos: 400 }] })
    rechazo(await sinTocar(f, () => retirar(f)), 400, 'PACK_NOT_PAID', { message: textoDePaquete('PACK_NOT_PAID') })
  })

  it('un paquete ya retirado, también desde un caso viejo → PACK_ALREADY_REFUNDED', async () => {
    const f = await conCaso()
    const vieja = await abrir(f)
    contesta(await retirar(f, { vista: vieja, delCaso: true }), 'RETIRADO')
    rechazo(await sinTocar(f, () => retirar(f, { vista: vieja, delCaso: true })), 409, 'PACK_ALREADY_REFUNDED')
    rechazo(await sinTocar(f, () => retirar(f, { vista: vieja })), 409, 'PACK_ALREADY_REFUNDED')
  })

  it('clases cambiadas → PACK_CLASSES_CHANGED', async () => {
    const f = await conCaso()
    const vista = await abrir(f)
    await usarUnaClase(f)
    for (const delCaso of [true, false])
      rechazo(await sinTocar(f, () => retirar(f, { vista, delCaso })), 409, 'PACK_CLASSES_CHANGED', {
        message: textoDePaquete('PACK_CLASSES_CHANGED'),
      })
  })
})

describe('hz:433063d4:D18 con hz:ac5a6c53:D1 · lo que devolvió la terminal abre UN caso por hecho, por la ruta real de la TPV', () => {
  let n = 0
  /** La terminal ya devolvió a la tarjeta y avisa a su ruta, como la app. */
  const avisar = (f: Folio, centavos: number, o: { cobro?: string; llave?: string } = {}) => {
    const cuerpo = {
      venueId: t.venueId,
      originalPaymentId: o.cobro ?? f.pagos[0].id,
      originalOrderId: f.orderId,
      amount: centavos,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: t.comercioId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-UNO-${++n}`,
      isPartialRefund: true,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: randomUUID(),
    }
    return () => post(`/api/v1/tpv/venues/${t.venueId}/refunds`, cuerpo)
  }
  const casos = async (f: Folio) =>
    (
      await prisma.moneyAnomaly.findMany({
        where: { venueId: t.venueId, expectedState: { path: ['orderId'], equals: f.orderId } },
        orderBy: { detectedAt: 'asc' },
        take: 10,
      })
    ).map(c => [c.category, c.amount?.toFixed(2)])

  it('se registra → sólo «Paquete sin respaldo»; el reenvío no abre otro', async () => {
    const f = await t.folio({ cobros: [tarjeta(1000)] })
    const enviar = avisar(f, 40000)
    for (let vez = 0; vez < 2; vez++) {
      const res = await enviar()
      expect([res.status, res.body.message]).toEqual([201, 'Refund recorded successfully'])
      expect(await casos(f)).toEqual([['CREDIT_PACK_UNBACKED', '400.00']])
    }
    expect(await prisma.payment.count({ where: { orderId: f.orderId, type: 'REFUND' } })).toBe(1)
  })

  it('se rechaza (el cobro no quedó completado) → sólo el caso de la devolución sin registrar; el paquete no abre el suyo por un dinero que no se anotó', async () => {
    const f = await t.folio({ cobros: [tarjeta(1000)] })
    const fallido = await t.cobro(f.orderId, { ...tarjeta(1000), status: 'FAILED' })
    const enviar = avisar(f, 40000, { cobro: fallido.id })
    for (let vez = 0; vez < 2; vez++) {
      expect((await enviar()).status).toBe(400)
      expect(await casos(f)).toEqual([['TPV_REFUND_NOT_RECORDED', '400.00']])
    }
    expect((await abrir(f)).caso).toBeNull()
  })

  it('una devolución registrada y otra que ya no cabe son dos hechos: un caso cada una', async () => {
    const f = await t.folio({ cobros: [tarjeta(1000)] })
    expect((await avisar(f, 100000)()).status).toBe(201)
    expect(await casos(f)).toEqual([['CREDIT_PACK_UNBACKED', '1000.00']])
    expect((await avisar(f, 30000)()).status).toBe(400)
    expect(await casos(f)).toEqual([
      ['CREDIT_PACK_UNBACKED', '1000.00'],
      ['TPV_REFUND_NOT_RECORDED', '300.00'],
    ])
  })
})

describe('hz:433063d4:D18 · «El negocio absorbe» · por la app real y con sesión', () => {
  it('absorber guarda $900 y cierra; sale $50 más → el MISMO caso se reabre con plazo nuevo', async () => {
    const f = await conCaso()
    const { id } = await envejecer(f)
    contesta(await sinDinero(f, () => absorber(f)), 'ABSORBIDO')
    expect(await absorcionDe(f)).toMatchObject({ absorbedCents: 90000, faltanteVistoCents: 90000, staffId: t.staffId })
    expect((await compraDe(f.linea))!).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 10 }] })
    expect(await casoDe(f)).toMatchObject({ id, resolvedAt: expect.any(Date), resolvedBy: t.staffId, resolution: 'El negocio absorbe' })
    expect(await bitacora(f.orderId, 'CREDIT_PACK_SHORTFALL_ABSORBED')).toMatchObject([
      { staffId: t.staffId, entity: 'Order', data: { absorbed: 900, shortfallSeen: 900, absorbedTotal: 900 } },
    ])
    expect((await abrir(f)).caso).toBeNull()

    await terminal(f, 5000)
    const reabierto = (await casoDe(f))!
    expect(reabierto).toMatchObject({ id, amount: D(50), resolvedAt: null, escalatedAt: null })
    expect(reabierto.dueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * 24 * 3_600_000)
    expect((reabierto.observedState as any).historial).toMatchObject([{ resolution: 'El negocio absorbe', resolvedBy: t.staffId }])

    // Absorber otra vez suma: nunca resta lo de antes.
    contesta(await absorber(f), 'ABSORBIDO')
    expect(await absorcionDe(f)).toMatchObject({ absorbedCents: 95000, faltanteVistoCents: 5000 })
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
    expect(await bitacora(f.orderId, 'CREDIT_PACK_SHORTFALL_ABSORBED')).toMatchObject([
      {},
      { data: { absorbed: 50, shortfallSeen: 50, absorbedTotal: 950 } },
    ])
  })

  it('dos paquetes de $1,000 ($900 tarjeta + $1,100 efectivo); la TPV devuelve $900; «El negocio absorbe $900»; retirar A sin dinero → lo absorbido vuelve a 0 y un reembolso normal de $1,000 en efectivo se rechaza (PACK_MONEY_RESERVED)', async () => {
    const f = await t.folio({ paquetes: 2, cobros: [tarjeta(900), { pesos: 1100 }] })
    await terminal(f, 90000)
    expect((await abrir(f)).caso).toMatchObject({ faltanteCents: 90000 })
    contesta(await absorber(f), 'ABSORBIDO')
    contesta(await sinDinero(f, () => retirar(f)), 'RETIRADO')
    expect((await absorcionDe(f))!.absorbedCents).toBe(0)
    expect((await casoDe(f))!.resolvedAt).not.toBeNull() // conserva $1,100 y B pide $1,000
    const reembolso = (amount: number) =>
      post(`/api/v1/dashboard/venues/${t.venueId}/payments/${f.pagos[1].id}/refund`, { amount, reason: 'RETURNED_GOODS' })
    rechazo(await sinTocar(f, () => reembolso(100000)), 400, 'PACK_MONEY_RESERVED', { message: textoDePaquete('PACK_MONEY_RESERVED') })
    // Los $100 que no son de B sí salen.
    expect((await reembolso(10000)).status).toBe(201)
  })

  it('retirar uno de dos con lo absorbido en 0 puede reabrir el caso, con lo que le falta al otro', async () => {
    const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
    await terminal(f, 150000)
    contesta(await absorber(f), 'ABSORBIDO')
    const { id } = await envejecer(f)
    contesta(await retirar(f), 'RETIRADO')
    expect((await absorcionDe(f))!.absorbedCents).toBe(0)
    expect(await casoDe(f)).toMatchObject({ id, amount: D(500), resolvedAt: null, escalatedAt: null })
  })
})

// «El paquete se queda con sus clases» tiene que ser verdad también para un paquete pagado que nunca se entregó porque la cuenta ya no
// conservaba su dinero: lo que pone el negocio cuenta para entregarlo (la condición 3 de `entregaDelFolio.ts`).
describe('hz:433063d4:D18 · «El negocio absorbe» un paquete retenido: la clienta recibe sus clases', () => {
  /** La revisión nocturna real: sus dos pasadas de paquetes, sólo sobre este negocio (la base desechable la comparten las suites). */
  const noche = async () => {
    const deAqui = async <T extends { venueId: string }>(filas: Promise<T[]>) => (await filas).filter(c => c.venueId === t.venueId)
    const todas = { despuesDe: null, limite: 2_147_483_647 } // sin tope: se filtra después, y otra suite puede dejar los suyos
    const r = await new GiftCardReconciliationJob({
      cron: { start: jest.fn(), stop: jest.fn() },
      buscarCuentasPagadasConPendientes: async () => [],
      buscarSaldosDescuadrados: async () => [],
      buscarCobrosConSaldoSinCanje: async () => [],
      buscarReembolsosSinReverso: async () => [],
      buscarCancelacionesAtoradas: async () => [],
      buscarCandidatasSinRespaldo: async () => [],
      buscarCandidatasEnCero: async () => [],
      buscarFoliosConPaquetePorEntregar: async o => (o.despuesDe ? [] : deAqui(nocheReal.buscarFoliosConPaquetePorEntregar(todas))),
      buscarCasosDelPaqueteAbiertos: async o => (o.despuesDe ? [] : deAqui(nocheReal.buscarCasosDelPaqueteAbiertos(todas))),
    }).runNow()
    expect(r).toMatchObject({ fallidas: 0, skipped: false })
  }
  const held = (linea: string) => prisma.moneyAnomaly.findFirst({ where: { stripeEventId: `order-item:${linea}` } })
  const enLaTienda = (f: Folio) =>
    prisma.onlineOrder.create({
      data: {
        venueId: t.venueId,
        orderId: f.orderId,
        trackingToken: randomUUID(),
        paymentMode: 'PAY_AT_PICKUP',
        requiresAcceptance: false,
        status: 'COMPLETED',
        acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
      },
    })
  /**
   * Un folio de la tienda pagado cuyo paquete no se alcanzó a entregar, y la terminal ya devolvió su dinero: la revisión nocturna lo retiene
   * y el folio enseña su caso. `antes` toca el renglón antes de esa noche.
   */
  async function retenido(motivo: string, antes?: (f: Folio) => Promise<unknown>) {
    const f = await t.folio({ retenido: true, cobros: [tarjeta(1000)] })
    await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: `order-item:${f.linea}` } }) // el motivo lo pone la noche
    await enLaTienda(f)
    await antes?.(f)
    await terminal(f, 100000)
    await noche()
    expect(await held(f.linea)).toMatchObject({ resolvedAt: null, observedState: { motivo } })
    expect(await compraDe(f.linea)).toBeNull()
    expect((await casoDe(f))!.resolvedAt).toBeNull()
    return f
  }
  const entregada = { status: 'ACTIVE', orderItemId: expect.any(String), itemBalances: [{ originalQuantity: 10, remainingQuantity: 10 }] }

  it('retenido por falta de dinero + absorber → una compra viva con todas sus clases, el HELD y el caso cerrados; la misma llave otra vez → la misma compra', async () => {
    const f = await retenido(MOTIVO_SIN_DINERO)
    const [vista, llave] = [await abrir(f), randomUUID()]
    expect(vista.paquetes[0].estado).toBe('RETENIDO')
    contesta(await sinDinero(f, () => absorber(f, { vista, llave })), 'ABSORBIDO')

    const compra = (await compraDe(f.linea))!
    expect(compra).toMatchObject(entregada)
    // Quién lo entregó y por qué: no fue el sistema al quedar pagado.
    expect(await held(f.linea)).toMatchObject({
      resolvedAt: expect.any(Date),
      resolvedBy: t.staffId,
      resolutionKind: 'EXPLICADO',
      resolution: 'Entregado: el negocio absorbió el faltante',
    })
    expect(await casoDe(f)).toMatchObject({ resolvedAt: expect.any(Date), resolution: 'El negocio absorbe' })
    expect(await abrir(f)).toMatchObject({ caso: null, paquetes: [{ estado: 'ENTREGADO' }] })

    contesta(await sinTocar(f, () => absorber(f, { vista, llave })), 'ABSORBIDO')
    await noche()
    expect(await prisma.creditPackPurchase.findMany({ where: { orderItemId: f.linea }, select: { id: true }, take: 5 })).toEqual([
      { id: compra.id },
    ])
    expect(await prisma.creditTransaction.count({ where: { creditPackPurchaseId: compra.id } })).toBe(1)
  })

  it('con lo absorbido ya guardado y el paquete todavía retenido → la revisión nocturna lo entrega', async () => {
    const f = await retenido(MOTIVO_SIN_DINERO)
    await prisma.folioPackAbsorption.create({
      data: { venueId: t.venueId, orderId: f.orderId, absorbedCents: 100000, faltanteVistoCents: 100000, staffId: t.staffId },
    })
    await noche()
    expect(await compraDe(f.linea)).toMatchObject(entregada)
    expect(await held(f.linea)).toMatchObject({
      resolvedAt: expect.any(Date),
      resolvedBy: 'SYSTEM',
      resolution: 'Entregado al quedar pagado',
    })
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
  })

  it('lo absorbido a medias no alcanza: sigue retenido', async () => {
    const f = await retenido(MOTIVO_SIN_DINERO)
    await prisma.folioPackAbsorption.create({
      data: { venueId: t.venueId, orderId: f.orderId, absorbedCents: 99900, faltanteVistoCents: 99900, staffId: t.staffId },
    })
    await noche()
    expect(await compraDe(f.linea)).toBeNull()
    expect((await held(f.linea))!.resolvedAt).toBeNull()
  })

  it('retenido por un descuento en el renglón + absorber → sigue retenido, sin clases', async () => {
    const f = await retenido(MOTIVO_CON_DESCUENTO, ({ linea }) =>
      prisma.orderItem.update({ where: { id: linea }, data: { discountAmount: D(100), total: D(900) } }),
    )
    contesta(await absorber(f), 'ABSORBIDO')
    // El faltante ya lo puso el negocio: ese caso se cierra. El del renglón sigue: todavía hay que corregirlo.
    expect(await casoDe(f)).toMatchObject({ resolvedAt: expect.any(Date), resolvedBy: t.staffId, resolution: 'El negocio absorbe' })
    expect((await held(f.linea))!.resolvedAt).toBeNull()
    await noche()
    expect(await compraDe(f.linea)).toBeNull()
    expect((await held(f.linea))!.resolvedAt).toBeNull()
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
  })

  /** Dos paquetes: A entregado (con una clase usada) y B retenido, porque la terminal devolvió el dinero de uno antes de entregarlo. */
  async function unoEntregadoYOtroRetenido() {
    const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
    await enLaTienda(f)
    await usarUnaClase(f)
    // B no se alcanzó a entregar.
    await prisma.creditTransaction.deleteMany({ where: { creditPackPurchaseId: f.compras[1] } })
    await prisma.creditPackPurchase.delete({ where: { id: f.compras[1] } })
    await terminal(f, 100000)
    await noche()
    expect(await held(f.lineas[1])).toMatchObject({ resolvedAt: null, observedState: { motivo: MOTIVO_SIN_DINERO } })
    return f
  }

  it('dos paquetes, uno entregado y otro retenido + absorber → el retenido se entrega una vez y el otro no se toca', async () => {
    const f = await unoEntregadoYOtroRetenido()
    const deA = async () => ({
      compra: await compraDe(f.linea),
      movimientos: await prisma.creditTransaction.count({ where: { creditPackPurchaseId: f.compraId! } }),
    })
    const antes = await deA()
    contesta(await absorber(f), 'ABSORBIDO')
    expect(await compraDe(f.lineas[1])).toMatchObject(entregada)
    expect((await held(f.lineas[1]))!.resolvedAt).not.toBeNull()
    expect(await deA()).toEqual(antes)
    expect(await held(f.linea)).toBeNull()
    expect(await casoDe(f)).toMatchObject({ resolvedAt: expect.any(Date), resolution: 'El negocio absorbe' })
  })

  it('un paquete ya entregado + absorber → igual, sin otra compra', async () => {
    const f = await conCaso()
    await enLaTienda(f)
    await usarUnaClase(f)
    const antes = [await compraDe(f.linea), await prisma.creditTransaction.count({ where: { creditPackPurchaseId: f.compraId! } })]
    contesta(await absorber(f), 'ABSORBIDO')
    await noche()
    expect([await compraDe(f.linea), await prisma.creditTransaction.count({ where: { creditPackPurchaseId: f.compraId! } })]).toEqual(antes)
    expect(await held(f.linea)).toBeNull()
  })

  /** Dos paquetes retenidos: la terminal devolvió el dinero de uno antes de entregarlos. */
  async function dosRetenidos() {
    const f = await t.folio({ paquetes: 2, retenido: true, cobros: [tarjeta(2000)] })
    await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { in: f.lineas.map(l => `order-item:${l}`) } } })
    await enLaTienda(f)
    await terminal(f, 100000)
    await noche()
    for (const linea of f.lineas)
      expect(await held(linea)).toMatchObject({ resolvedAt: null, observedState: { motivo: MOTIVO_SIN_DINERO } })
    expect(await casoDe(f)).toMatchObject({ resolvedAt: null, amount: D(1000) })
    return f
  }

  it('dos retenidos y la cuenta conserva el dinero de uno: retirar A entrega B en el mismo toque', async () => {
    const f = await dosRetenidos()
    const [a, b] = f.lineas
    contesta(await sinDinero(f, () => retirar(f, { linea: a, delCaso: true })), 'RETIRADO')
    expect(await compraDe(a)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    expect(await compraDe(b)).toMatchObject(entregada)
    expect(await held(b)).toMatchObject({
      resolvedAt: expect.any(Date),
      resolvedBy: t.staffId,
      resolutionKind: 'EXPLICADO',
      resolution: 'Entregado: se retiró otro paquete del folio',
    })
    expect(await casoDe(f)).toMatchObject({ resolvedAt: expect.any(Date), resolution: 'Retirar el paquete' })
    expect(await abrir(f)).toMatchObject({ caso: null, paquetes: [{ estado: 'DEVUELTO' }, { estado: 'ENTREGADO' }] })
  })

  it('volvió el dinero de un paquete retenido: el toque desde el caso dice que ya no hay faltante y lo entrega, sin absorber ni retirar', async () => {
    for (const tocar of [absorber, retirar]) {
      const f = await retenido(MOTIVO_SIN_DINERO)
      const vista = await abrir(f)
      await t.cobro(f.orderId, { pesos: 1000 }) // la cola sin red de otra caja
      contesta(await tocar(f, { vista, delCaso: true }), 'YA_TIENE_DINERO')
      expect(await compraDe(f.linea)).toMatchObject(entregada)
      expect(await held(f.linea)).toMatchObject({
        resolvedAt: expect.any(Date),
        resolvedBy: t.staffId,
        resolution: 'Entregado: el folio ya no tiene faltante',
      })
      expect(await absorcionDe(f)).toBeNull()
      expect((await casoDe(f))!.resolvedAt).not.toBeNull()
    }
  })

  it('retirar el ÚNICO paquete retenido nunca lo entrega, aunque la cuenta ya tenga su dinero', async () => {
    const f = await retenido(MOTIVO_SIN_DINERO)
    await t.cobro(f.orderId, { pesos: 1000 })
    contesta(await retirar(f), 'RETIRADO')
    await noche()
    expect(await compraDe(f.linea)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    expect(await prisma.creditTransaction.count({ where: { creditPackPurchase: { orderItemId: f.linea } } })).toBe(0)
    expect(await held(f.linea)).toMatchObject({ resolvedAt: expect.any(Date), resolution: 'Retirado sin entregar: «Retirar el paquete»' })
  })

  // Retirar A toma sus saldos y su compra y, con ellos en la mano, entrega B (sus renglones, su compra, su caso y el `CreditPack`). Con
  // quien usa las clases de A o edita ese paquete en el catálogo a la vez, ninguna se traba: una espera a la otra y las dos terminan.
  describe('retirar A, ya entregado, entrega B retenido, a la vez que…', () => {
    sinReintentoPorInterbloqueo()
    const elPaquete = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM "CreditPack" WHERE id = ${t.packId} FOR UPDATE`

    it('…se usa una clase de A → gana una; la otra ve el cambio', async () => {
      for (const primeroElRetiro of [true, false]) {
        const f = await unoEntregadoYOtroRetenido()
        const [a, b] = f.lineas
        const vista = await abrir(f)
        const retira = () => retirar(f, { vista, linea: a, delCaso: true })
        const usa = () => asentar(usarUnaClase(f))
        const r = await enFila(elSaldo(f.saldoId), primeroElRetiro ? [retira, usa] : [usa, retira])
        const [gerente, clase] = primeroElRetiro ? r : [r[1], r[0]]
        if (primeroElRetiro) {
          contesta(gerente, 'RETIRADO')
          expect(clase).toMatchObject({ ok: false, error: { message: 'No hay creditos disponibles para canjear' } })
          expect(await compraDe(a)).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
          expect(await compraDe(b)).toMatchObject(entregada)
          expect((await casoDe(f))!.resolvedAt).not.toBeNull()
        } else {
          rechazo(gerente, 409, 'PACK_CLASSES_CHANGED')
          expect(clase).toEqual({ ok: true, error: null })
          expect(await compraDe(a)).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 8 }] })
          expect(await compraDe(b)).toBeNull()
          expect(await held(b)).toMatchObject({ resolvedAt: null })
        }
      }
    })

    it('…la DUEÑA edita ese paquete y le cambia el producto → las dos terminan; B se entrega como se vendió', async () => {
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: t.yoga } })
      const datos = { venueId: t.venueId, sku: `PI-${cuid()}`, name: 'Pilates', type: 'CLASS', categoryId, price: D(200) } as const
      const pilates = (await prisma.product.create({ data: datos })).id
      const editar = (productId: string) => updateCreditPack(t.venueId, t.packId, { items: [{ productId, quantity: 10 }] })
      try {
        for (const primeroElRetiro of [true, false]) {
          const f = await unoEntregadoYOtroRetenido()
          const [a, b] = f.lineas
          // La primera venta en la tienda también escribe el `CreditPack` (`soldInStoreAt`): el candado más fuerte que toma la entrega.
          await prisma.creditPack.update({ where: { id: t.packId }, data: { soldInStoreAt: null } })
          await editar(t.yoga)
          const vista = await abrir(f)
          const retira = () => retirar(f, { vista, linea: a, delCaso: true })
          const edita = () => asentar(editar(pilates))
          const r = await enFila(elPaquete, primeroElRetiro ? [retira, edita] : [edita, retira])
          const [gerente, duena] = primeroElRetiro ? r : [r[1], r[0]]
          contesta(gerente, 'RETIRADO')
          expect(duena).toEqual({ ok: true, error: null })
          expect((await compraDe(a))!.status).toBe('REFUNDED')
          expect(await compraDe(b)).toMatchObject({ ...entregada, itemBalances: [{ productId: t.yoga, remainingQuantity: 10 }] })
          expect(await prisma.creditPack.findUniqueOrThrow({ where: { id: t.packId }, include: { items: true } })).toMatchObject({
            soldInStoreAt: expect.any(Date),
            items: [{ productId: pilates }],
          })
        }
      } finally {
        await editar(t.yoga)
      }
    })
  })

  describe('a la vez que la revisión nocturna', () => {
    sinReintentoPorInterbloqueo()
    const laNoche = (f: Folio) => () =>
      asentar(
        withDeadlockRetry(tx => entregarPaquetesSiProcedeEnTx(tx, { venueId: t.venueId, orderId: f.orderId }), { etiqueta: 'prueba' }),
      )

    it('absorber y la revisión nocturna a la vez → una sola entrega', async () => {
      for (const primeroLaNoche of [true, false]) {
        const f = await retenido(MOTIVO_SIN_DINERO)
        const vista = await abrir(f)
        const absorbe = () => absorber(f, { vista })
        const r = await enFila(laCuenta(f), primeroLaNoche ? [laNoche(f), absorbe] : [absorbe, laNoche(f)])
        const [revision, gerente] = primeroLaNoche ? r : [r[1], r[0]]
        expect(revision).toEqual({ ok: true, error: null })
        contesta(gerente, 'ABSORBIDO')
        expect(await compraDe(f.linea)).toMatchObject(entregada)
      }
    })

    it('retirar A, que entrega B, y la revisión nocturna a la vez → B se entrega una vez', async () => {
      for (const primeroLaNoche of [true, false]) {
        const f = await dosRetenidos()
        const vista = await abrir(f)
        const retira = () => retirar(f, { vista, delCaso: true })
        const r = await enFila(laCuenta(f), primeroLaNoche ? [laNoche(f), retira] : [retira, laNoche(f)])
        const [revision, gerente] = primeroLaNoche ? r : [r[1], r[0]]
        expect(revision).toEqual({ ok: true, error: null })
        contesta(gerente, 'RETIRADO')
        expect((await compraDe(f.lineas[0]))!.status).toBe('REFUNDED')
        expect(await compraDe(f.lineas[1])).toMatchObject(entregada)
      }
    })
  })
})

describe('hz:433063d4:D18 · los números del caso se releen al tocar', () => {
  it('faltante cambiado → PACK_CASE_CHANGED en retirar y en absorber, sin actuar', async () => {
    const f = await conCaso()
    const vista = await abrir(f)
    await terminal(f, 5000)
    const ahora = {
      message: textoDePaquete('PACK_CASE_CHANGED'),
      details: { faltanteCents: 95000, conservadoVentaCents: 5000, pideCents: 100000 },
    }
    rechazo(await sinTocar(f, () => retirar(f, { vista, delCaso: true })), 409, 'PACK_CASE_CHANGED', ahora)
    rechazo(await sinTocar(f, () => absorber(f, { vista })), 409, 'PACK_CASE_CHANGED', ahora)
    // Con los números de ahora sí pasa, también con la llave del intento rechazado: no se guardó.
    const llave = randomUUID()
    rechazo(await absorber(f, { vista, llave }), 409, 'PACK_CASE_CHANGED')
    contesta(await absorber(f, { llave }), 'ABSORBIDO')
  })

  it('cobro tardío → YA_TIENE_DINERO y caso cerrado', async () => {
    for (const tocar of [retirar, absorber]) {
      const f = await conCaso()
      const vista = await abrir(f)
      await t.cobro(f.orderId, { pesos: 900 }) // la cola sin red de otra caja
      contesta(await tocar(f, { vista, delCaso: true }), 'YA_TIENE_DINERO')
      expect(await casoDe(f)).toMatchObject({
        resolvedAt: expect.any(Date),
        resolvedBy: t.staffId,
        resolution: 'El folio ya no tiene faltante',
      })
      expect(await compraDe(f.linea)).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 10 }] })
      expect(await absorcionDe(f)).toBeNull()
      expect(await bitacora(f.orderId, 'CREDIT_PACK_SHORTFALL_ABSORBED')).toEqual([])
    }
  })
})

describe('hz:433063d4:D18 · una sola vez', () => {
  it('misma llave → mismo resultado', async () => {
    const f = await conCaso()
    const [vista, llave] = [await abrir(f), randomUUID()]
    contesta(await absorber(f, { vista, llave }), 'ABSORBIDO')
    contesta(await sinTocar(f, () => absorber(f, { vista, llave })), 'ABSORBIDO')
    // Con otro cuerpo no es un reenvío.
    const otro = { idempotencyKey: llave, faltanteVistoCents: 1 }
    rechazo(await sinTocar(f, () => post(`${ruta(f)}/absorb`, otro)), 409, 'IDEMPOTENCY_KEY_REUSED')

    const g = await conCaso()
    const hoja = await abrir(g)
    contesta(await retirar(g, { vista: hoja, llave, delCaso: true }), 'RETIRADO')
    contesta(await sinTocar(g, () => retirar(g, { vista: hoja, llave, delCaso: true })), 'RETIRADO')
    rechazo(await sinTocar(g, () => retirar(g, { vista: hoja, llave })), 409, 'IDEMPOTENCY_KEY_REUSED')

    // «Ya tiene el dinero» también es la respuesta de esa llave, aunque después el folio cambie.
    const h = await conCaso()
    const tardia = await abrir(h)
    await t.cobro(h.orderId, { pesos: 900 })
    contesta(await absorber(h, { vista: tardia, llave }), 'YA_TIENE_DINERO')
    await terminal(h, 5000)
    contesta(await sinTocar(h, () => absorber(h, { vista: tardia, llave })), 'YA_TIENE_DINERO')
  })
})

describe('hz:433063d4:D18 · quién puede', () => {
  it('sin creditPacks:delete → 403', async () => {
    const f = await conCaso()
    const { token } = await t.persona('CASHIER', ['orders:read', 'payments:read', 'payments:refund', 'creditPacks:read'])
    const vista = await abrir(f)
    expect((await sinTocar(f, () => retirar(f, { vista, token }))).status).toBe(403)
    expect((await sinTocar(f, () => absorber(f, { vista, token }))).status).toBe(403)
  })

  it('con creditPacks:delete y sin creditPacks:read: abre el folio y retira con las clases que ve', async () => {
    const f = await t.folio({ saldos: [{ total: 10, restantes: 7 }] })
    const { token } = await t.persona('KITCHEN', ['orders:read', 'creditPacks:delete'])
    const res = await request(server).get(ruta(f)).set('Authorization', `Bearer ${token}`)
    contesta(await retirar(f, { vista: res.body, token }), 'RETIRADO')
  })

  it('absorber sin payments:read → 403 y no guarda nada', async () => {
    const f = await conCaso()
    const { token } = await t.persona('WAITER', ['orders:read', 'creditPacks:read', 'creditPacks:delete'])
    const vista = await abrir(f)
    expect((await sinTocar(f, () => absorber(f, { vista, token }))).status).toBe(403)
    // Retirar sólo pide creditPacks:delete; los números del caso, si cambiaron, no se le enseñan a quien no ve cobros.
    await terminal(f, 5000)
    const cambiado = await sinTocar(f, () => retirar(f, { vista, delCaso: true, token }))
    rechazo(cambiado, 409, 'PACK_CASE_CHANGED')
    expect(cambiado.body.details).toBeUndefined()
    contesta(await retirar(f, { token }), 'RETIRADO')
  })

  it('sin sesión → 401; el folio de otro negocio o sin ese paquete → 404; un cuerpo mal hecho → 400', async () => {
    const f = await conCaso()
    const bueno = { idempotencyKey: randomUUID(), faltanteVistoCents: 90000 }
    const deRetirar = { idempotencyKey: randomUUID(), clasesVistas: [], movimientosVistos: 0, faltanteVistoCents: null }
    expect(
      (
        await request(server)
          .post(`${ruta(f)}/absorb`)
          .send(bueno)
      ).status,
    ).toBe(401)
    for (const malo of [{}, { ...bueno, faltanteVistoCents: 0 }, { ...bueno, faltanteVistoCents: 1.5 }, { ...bueno, idempotencyKey: 'x' }])
      expect((await sinTocar(f, () => post(`${ruta(f)}/absorb`, malo))).status).toBe(400)
    for (const malo of [{}, { ...deRetirar, faltanteVistoCents: undefined }, { ...deRetirar, idempotencyKey: 'con espacio' }])
      expect((await sinTocar(f, () => post(`${ruta(f)}/${f.linea}/retire`, malo))).status).toBe(400)
    const otra = await sembrarTienda('d18-caso-ajena')
    try {
      const ajeno = await otra.folio()
      const enMiNegocio = { ...f, orderId: ajeno.orderId }
      expect((await post(`${ruta(enMiNegocio)}/absorb`, bueno)).status).toBe(404)
      expect((await post(`${ruta(enMiNegocio)}/${ajeno.linea}/retire`, deRetirar)).status).toBe(404)
      expect((await post(`${ruta(f)}/${ajeno.linea}/retire`, deRetirar)).status).toBe(404)
      expect((await compraDe(ajeno.linea))!.status).toBe('ACTIVE')
    } finally {
      await otra.limpiar()
    }
  })
})

// hz:80ad6cb1:D2 (develop): el vigilante es el único dueño del «Cobro de más» (`WATCHDOG_OVERPAYMENT`). En un folio con paquete los dos
// casos conviven: cada uno con su llave, su monto y quién lo cierra.
describe('hz:433063d4:D18 · la clienta pagó dos veces: el «Cobro de más» y el paquete, cada uno por su lado', () => {
  /**
   * Los casos que la consulta de producción propone para este folio. Es la MISMA consulta, sin su tope por corrida: lee toda la base, y otra
   * suite puede dejar más candidatos que ese tope (`mesas/httpOperationOutcome` deja ~1,600), así que este folio no alcanzaría a salir.
   */
  const delVigilante = async (f: Folio) => {
    const { casos } = buildWatchdogSql()
    const tope = new RegExp(`LIMIT ${CASOS_POR_CORRIDA}\\s*$`)
    expect(casos).toMatch(tope)
    return prisma.$queryRawUnsafe<CandidatoDelVigilante[]>(`SELECT * FROM (${casos.replace(tope, '')}) c WHERE c.order_id = $1`, f.orderId)
  }
  const cobroDeMas = (f: Folio) =>
    prisma.moneyAnomaly.findFirstOrThrow({
      where: { category: 'WATCHDOG_OVERPAYMENT', expectedState: { path: ['orderId'], equals: f.orderId } },
    })
  const devolver = (f: Folio, cobro: number, amount: number) =>
    post(`/api/v1/dashboard/venues/${t.venueId}/payments/${f.pagos[cobro].id}/refund`, { amount, reason: 'ACCIDENTAL_CHARGE' })
  /** El folio de $1,000 cobrado dos veces, con su «Cobro de más» de $1,000 ya abierto por el vigilante. */
  async function pagadoDosVeces(cobros: DatosDelCobro[]) {
    const f = await t.folio({ cobros })
    const candidatos = await delVigilante(f)
    expect(candidatos).toEqual([expect.objectContaining({ category: 'WATCHDOG_OVERPAYMENT', monto: D(1000) })])
    expect(await abrirCasosDelVigilante(candidatos)).toEqual({ abiertos: 1, actualizados: 0 })
    return f
  }

  it('devolver sólo el sobrante no toca el paquete ni abre su caso; un peso más ya es del paquete', async () => {
    const f = await pagadoDosVeces([{}, {}])
    expect((await devolver(f, 1, 100000)).status).toBe(201)
    expect(await casoDe(f)).toBeNull()
    expect(await compraDe(f.linea)).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 10 }] })
    expect((await abrir(f)).caso).toBeNull()
    rechazo(await sinTocar(f, () => devolver(f, 0, 100)), 400, 'PACK_MONEY_RESERVED')

    // El «Cobro de más» sigue abierto con su monto: la corrida siguiente le agrega lo devuelto y una persona lo cierra «Devuelto».
    expect(await cobroDeMas(f)).toMatchObject({ resolvedAt: null, amount: D(1000) })
    await abrirCasosDelVigilante(await delVigilante(f))
    expect(await cobroDeMas(f)).toMatchObject({ resolvedAt: null, amount: D(1000) })
    expect(JSON.stringify((await cobroDeMas(f)).observedState)).toContain('otras_devoluciones=1000.00')
  })

  it('si la terminal devuelve de más, nace el del paquete: ninguno cierra al otro', async () => {
    const f = await pagadoDosVeces([tarjeta(1000), tarjeta(1000)])
    await terminal(f, 100000, 1) // el sobrante
    expect(await casoDe(f)).toBeNull()
    await terminal(f, 30000, 0) // y $300 que eran del paquete
    expect(await casoDe(f)).toMatchObject({ resolvedAt: null, amount: D(300) })
    expect(await cobroDeMas(f)).toMatchObject({ resolvedAt: null, amount: D(1000) })

    // Cerrar el «Cobro de más» desde la bandeja no cierra el del paquete, tampoco cuando el vigilante lo revisa vencido.
    const deMas = await cobroDeMas(f)
    await closeMoneyCase({ id: deMas.id, tipo: 'DEVUELTO', texto: 'Devuelto en la terminal', montoVisto: '1000.00', staffId: t.staffId })
    // El más viejo de la base: la corrida revisa 30 vencidos, y `escalatedAt` prueba que sí llegó a éste.
    await prisma.moneyAnomaly.update({ where: { id: (await casoDe(f))!.id }, data: { dueAt: new Date('2000-01-01T00:00:00Z') } })
    await revisarCasosVencidosDelPaquete()
    expect(await casoDe(f)).toMatchObject({ resolvedAt: null, amount: D(300), escalatedAt: expect.any(Date) })
    expect(await delVigilante(f)).toEqual([]) // lo ya atendido no vuelve

    // Y al revés: absorber cierra el del paquete y no reabre ni toca el otro.
    const cerrado = await cobroDeMas(f)
    contesta(await absorber(f), 'ABSORBIDO')
    expect((await casoDe(f))!.resolvedAt).not.toBeNull()
    expect(await cobroDeMas(f)).toEqual(cerrado)
  })

  it('absorber con el «Cobro de más» abierto lo deja abierto', async () => {
    const f = await pagadoDosVeces([tarjeta(1000), tarjeta(1000)])
    await terminal(f, 100000, 1)
    await terminal(f, 30000, 0)
    const abierto = await cobroDeMas(f)
    contesta(await absorber(f), 'ABSORBIDO')
    expect(await cobroDeMas(f)).toEqual(abierto)
  })
})

describe('hz:433063d4:D18 · «Entendido»', () => {
  const entendido = (f: Folio, noticeId: string, token?: string) => post(`${ruta(f)}/notices/${noticeId}/dismiss`, {}, token)

  it('«Entendido» quita el aviso', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    await terminal(f, 5000)
    await terminal(f, 3000)
    const { avisos } = await abrir(f)
    expect(avisos.map(a => a.amountCents)).toEqual([5000, 3000])

    // Sin payments:refund, 403; el aviso de otro folio, 404.
    const { token } = await t.persona('HOST', ['orders:read', 'payments:read', 'creditPacks:read', 'creditPacks:delete'])
    expect((await entendido(f, avisos[0].id, token)).status).toBe(403)
    const otro = await t.folio()
    expect((await entendido(otro, avisos[0].id)).status).toBe(404)
    expect((await abrir(f)).avisos).toHaveLength(2)

    expect((await sinDinero(f, () => entendido(f, avisos[0].id))).status).toBe(204)
    expect((await abrir(f)).avisos).toEqual([avisos[1]])
    const [quitado, vivo] = await avisosDe(f)
    expect(quitado).toMatchObject({ dismissedAt: expect.any(Date), dismissedByStaffId: t.staffId })
    expect(vivo).toMatchObject({ dismissedAt: null, dismissedByStaffId: null })

    // Otro toque no cambia quién ni cuándo, y deja un solo renglón en la bitácora.
    expect((await entendido(f, avisos[0].id)).status).toBe(204)
    expect((await avisosDe(f))[0]).toEqual(quitado)
    expect(await bitacora(avisos[0].id, 'CREDIT_PACK_NOTICE_DISMISSED')).toMatchObject([
      { staffId: t.staffId, data: { orderId: f.orderId, amount: 50 } },
    ])
  })
})

describe('hz:433063d4:D18 · dos a la vez', () => {
  const RONDAS = 4
  sinReintentoPorInterbloqueo()

  let masaje: string
  beforeAll(async () => {
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: t.yoga } })
    const sku = `MA-${cuid()}`
    const data = { venueId: t.venueId, sku, name: 'Masaje', type: 'APPOINTMENTS_SERVICE', categoryId, price: D(500) } as const
    masaje = (await prisma.product.create({ data })).id
  })

  /** Un paquete con clases de dos servicios y una cita de la titular que se paga con los dos saldos, pedidos en orden contrario a su id. */
  async function citaDeDosServicios() {
    const titular = await t.clienta()
    const f = await t.folio({
      titular,
      saldos: [
        { total: 10, restantes: 10 },
        { total: 5, restantes: 5 },
      ],
    })
    const [primero, segundo] = (await compraDe(f.linea))!.itemBalances.map(b => b.id).sort()
    await prisma.creditItemBalance.update({ where: { id: segundo }, data: { productId: masaje } })
    const startsAt = new Date(Date.now() + 48 * 3_600_000)
    const endsAt = new Date(startsAt.getTime() + 3_600_000)
    const cita = await prisma.reservation.create({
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
    const pagar = () =>
      asentar(
        withDeadlockRetry(
          tx =>
            redeemCreditsForReservation(tx, {
              venueId: t.venueId,
              reservationId: cita.id,
              confirmationCode: cita.confirmationCode,
              balanceIds: [segundo, primero],
              creditsPerBalance: 1,
              customerId: titular,
            }),
          { etiqueta: 'prueba-cita', timeout: 20_000 },
        ),
      )
    const cancelar = () =>
      asentar(
        refundCreditsForReservation({
          venueId: t.venueId,
          reservationId: cita.id,
          startsAt,
          policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
        }),
      )
    return { f, primero, pagar, cancelar }
  }
  const quedan = async (f: Folio) => (await compraDe(f.linea))!.itemBalances.reduce((s, b) => s + b.remainingQuantity, 0)

  it('cita de dos servicios con dos saldos del mismo paquete (en orden contrario al id) + «Retirar el paquete» a la vez (Promise.all) → las dos terminan', async () => {
    /** Gana una y la otra ve el cambio; ninguna se traba. */
    const terminan = async (f: Folio, retiro: Awaited<ReturnType<typeof retirar>>, cita: Awaited<ReturnType<typeof asentar>>) => {
      if (retiro.status === 200) {
        contesta(retiro, 'RETIRADO')
        expect(cita).toMatchObject({ ok: false, error: { message: 'Los creditos ya no estan activos' } })
        expect([(await compraDe(f.linea))!.status, await quedan(f)]).toEqual(['REFUNDED', 0])
      } else {
        rechazo(retiro, 409, 'PACK_CLASSES_CHANGED')
        expect(cita).toEqual({ ok: true, error: null })
        expect([(await compraDe(f.linea))!.status, await quedan(f)]).toEqual(['ACTIVE', 13])
      }
    }
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const { f, pagar } = await citaDeDosServicios()
      const vista = await abrir(f)
      const [retiro, cita] = await Promise.all([retirar(f, { vista }), pagar()])
      await terminan(f, retiro, cita)
    }
    // En fila, con cada una primero: las dos esperan el saldo de id menor; si una ya tuviera el otro, se trabarían.
    for (const primeroElRetiro of [true, false]) {
      const { f, primero, pagar } = await citaDeDosServicios()
      const vista = await abrir(f)
      const elRetiro = () => retirar(f, { vista })
      const r = await enFila(elSaldo(primero), primeroElRetiro ? [elRetiro, pagar] : [pagar, elRetiro])
      const [retiro, cita] = primeroElRetiro ? r : [r[1], r[0]]
      expect(retiro.status).toBe(primeroElRetiro ? 200 : 409)
      await terminan(f, retiro, cita)
    }
  })

  it('cancelar esa cita de dos servicios + «Retirar el paquete» a la vez (Promise.all) → las dos terminan', async () => {
    const terminan = async (f: Folio, retiro: Awaited<ReturnType<typeof retirar>>, cancelada: Awaited<ReturnType<typeof asentar>>) => {
      expect(cancelada).toEqual({ ok: true, error: null })
      if (retiro.status === 200) {
        // Lo devuelto nunca vuelve a tener clases, aunque la cita se cancele después.
        expect([(await compraDe(f.linea))!.status, await quedan(f)]).toEqual(['REFUNDED', 0])
      } else {
        rechazo(retiro, 409, 'PACK_CLASSES_CHANGED')
        expect([(await compraDe(f.linea))!.status, await quedan(f)]).toEqual(['ACTIVE', 15])
      }
    }
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const { f, pagar, cancelar } = await citaDeDosServicios()
      expect(await pagar()).toEqual({ ok: true, error: null })
      const vista = await abrir(f)
      const [retiro, cancelada] = await Promise.all([retirar(f, { vista }), cancelar()])
      await terminan(f, retiro, cancelada)
    }
    for (const primeroElRetiro of [true, false]) {
      const { f, primero, pagar, cancelar } = await citaDeDosServicios()
      expect(await pagar()).toEqual({ ok: true, error: null })
      const vista = await abrir(f)
      const elRetiro = () => retirar(f, { vista })
      const r = await enFila(elSaldo(primero), primeroElRetiro ? [elRetiro, cancelar] : [cancelar, elRetiro])
      const [retiro, cancelada] = primeroElRetiro ? r : [r[1], r[0]]
      expect(retiro.status).toBe(primeroElRetiro ? 200 : 409)
      await terminan(f, retiro, cancelada)
    }
  })

  it('la misma llave dos veces a la vez (doble clic con la red lenta) → una sola operación y las dos respuestas son ella', async () => {
    const f = await conCaso()
    const [vista, llave] = [await abrir(f), randomUUID()]
    const absorbe = () => absorber(f, { vista, llave })
    for (const res of await enFila(laCuenta(f), [absorbe, absorbe])) contesta(res, 'ABSORBIDO')
    expect((await absorcionDe(f))!.absorbedCents).toBe(90000)
    expect(await bitacora(f.orderId, 'CREDIT_PACK_SHORTFALL_ABSORBED')).toHaveLength(1)

    const g = await conCaso()
    const hoja = await abrir(g)
    const retira = () => retirar(g, { vista: hoja, llave, delCaso: true })
    for (const res of await enFila(laCuenta(g), [retira, retira])) contesta(res, 'RETIRADO')
    expect(await prisma.creditTransaction.count({ where: { creditPackPurchaseId: g.compraId!, type: 'REFUND' } })).toBe(1)
  })

  it('dos gerentes con el caso abierto: el segundo ve lo que hizo el primero y no actúa', async () => {
    const b = await t.persona()
    const pares = [
      // Los dos absorben: nunca se absorbe dos veces.
      [absorber, absorber, 'ABSORBIDO', { absorbido: 90000, compra: 'ACTIVE' }],
      // Uno absorbe y el otro retira: la clienta conserva sus clases.
      [absorber, retirar, 'ABSORBIDO', { absorbido: 90000, compra: 'ACTIVE' }],
      // Uno retira y el otro absorbe: no queda nada absorbido.
      [retirar, absorber, 'RETIRADO', { absorbido: null, compra: 'REFUNDED' }],
    ] as const
    for (const [uno, otro, resultado, queda] of pares) {
      const f = await conCaso()
      const vista = await abrir(f)
      const [primera, segunda] = await enFila(laCuenta(f), [
        () => uno(f, { vista, delCaso: true }),
        () => otro(f, { vista, delCaso: true, token: b.token }),
      ])
      contesta(primera, resultado)
      contesta(segunda, 'YA_TIENE_DINERO')
      expect({ absorbido: (await absorcionDe(f))?.absorbedCents ?? null, compra: (await compraDe(f.linea))!.status }).toEqual(queda)
    }
  })

  it('la terminal devuelve $50 más mientras el GERENTE absorbe o retira → el segundo en llegar ve los números de ahora', async () => {
    // La terminal primero: el faltante ya no es el que vio.
    for (const tocar of [absorber, retirar]) {
      const f = await conCaso()
      const vista = await abrir(f)
      const [tpv, gerente] = await enFila(laCuenta(f), [() => asentar(terminal(f, 5000)), () => tocar(f, { vista, delCaso: true })])
      expect(tpv).toEqual({ ok: true, error: null })
      rechazo(gerente, 409, 'PACK_CASE_CHANGED', { details: { faltanteCents: 95000 } })
      expect(await casoDe(f)).toMatchObject({ amount: D(950), resolvedAt: null })
    }
    // El gerente primero: absorbe $900 y esos $50 reabren el mismo caso.
    const f = await conCaso()
    const vista = await abrir(f)
    const [gerente, tpv] = await enFila(laCuenta(f), [() => absorber(f, { vista }), () => asentar(terminal(f, 5000))])
    contesta(gerente, 'ABSORBIDO')
    expect(tpv).toEqual({ ok: true, error: null })
    expect(await casoDe(f)).toMatchObject({ amount: D(50), resolvedAt: null })
  })
})
