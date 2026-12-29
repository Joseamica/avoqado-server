/**
 * El Reembolso del POS a saldo a favor por HTTP real contra Postgres real (spec 2026-10-30-saldo-a-favor §5.5, tarea S4). Las rutas,
 * los permisos, los validadores y los servicios son los de producción; sólo la identidad viene de cabeceras de prueba.
 *
 * Lo que un mock no prueba:
 * - una venta con tarjeta de la TPV se devuelve a saldo de OTRA clienta (mamá → hija) y el detalle del REFUND lo dice al reimprimir;
 * - 🔴 la app muere tras el commit y reenvía OTRA cajera con la misma llave: un solo reembolso, a nombre de la primera;
 * - el crédito de un Cambio REAL con raíz en tarjeta bancaria se pasa a saldo por la ruta del POS;
 * - «Sólo saldo a favor»: CASH con devolución de mercancía se rechaza sin escribir; con «es por defecto» pasa; y el registro tardío de
 *   lo que la terminal ya devolvió se acepta igual (el banco ya devolvió).
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=$HOME/.claude/worktrees/saldo-a-favor/avoqado-server \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "reembolsoDelPos" --ci
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    Object.assign(req, {
      authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: req.get('x-test-role') ?? 'OWNER' },
    })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { createExchange } from '@/services/exchanges/exchange.service'
import { marcarDevolucionEnTerminal, olvidarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { pasarLosTresMinutos, seedClothingSale } from '../exchanges/seedExchange'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default

const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use(
  (error: { statusCode?: number; message?: string; code?: string; details?: unknown }, _req: Request, res: Response, _n: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code, details: error.details })
  },
)

jest.setTimeout(120_000)

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []
let n = 0
const telefono = () => `55${String(10_000_000 + ((process.pid * 97 + ++n * 7919 + Date.now()) % 89_999_999)).padStart(8, '0')}`

/** Una venta de $500 de la MAMÁ (efectivo, o tarjeta de la TPV procesada por Avoqado), y su HIJA como otra clienta con teléfono. */
async function seed(opts: Parameters<typeof seedClothingSale>[0] = {}) {
  const s = await seedClothingSale(opts)
  fixtures.push(s)
  await prisma.staffVenue.updateMany({ where: { venueId: s.venueId, staffId: s.staffId }, data: { role: 'OWNER' } })
  await prisma.customer.update({ where: { id: s.customer.id }, data: { firstName: 'Mamá', lastName: 'Prueba', phone: telefono() } })
  const hija = await prisma.customer.create({ data: { venueId: s.venueId, firstName: 'Hija', lastName: 'Prueba', phone: telefono() } })
  return { ...s, hija }
}

const cabeceras = (staffId: string) => ({ 'x-test-actor': staffId, 'x-test-role': 'OWNER', 'x-device-id': 'caja-reembolso-1' })
const POST = (s: Seed, ruta: string, body: object, staffId = s.staffId, extra: Record<string, string> = {}) =>
  request(app)
    .post(`/api/v1/mobile/venues/${s.venueId}${ruta}`)
    .set({ ...cabeceras(staffId), ...extra })
    .send(body)
/** Un POS que ya sabe de «Sólo saldo a favor» (D1: ANDROID > 95). Sin cabeceras de versión, el SERVIDOR lo trata como app vieja. */
const APP_NUEVA = { 'x-device-platform': 'ANDROID', 'x-app-version-code': '96' }
const GET = (s: Seed, ruta: string) => request(app).get(`/api/v1/mobile/venues/${s.venueId}${ruta}`).set(cabeceras(s.staffId))
const llave = () => `pos-saldo-${randomUUID().slice(0, 12)}`
const reembolsos = (s: Seed) => prisma.payment.findMany({ where: { venueId: s.venueId, type: 'REFUND' }, take: 10 })
const soloSaldo = (s: Seed) =>
  prisma.venueSettings.upsert({
    where: { venueId: s.venueId },
    create: { venueId: s.venueId, storeCreditOnly: true },
    update: { storeCreditOnly: true },
  })

afterAll(async () => {
  for (const s of fixtures) {
    await prisma.transactionCost.deleteMany({ where: { payment: { venueId: s.venueId } } })
    await s.cleanup().catch(error => console.warn('reembolsoDelPos: la limpieza no terminó', String(error)))
  }
  await prisma.$disconnect()
})

describe('Reembolso del POS a saldo a favor · HTTP + Postgres real', () => {
  it('una venta con tarjeta de la TPV se devuelve a saldo de la HIJA: 201 con su storeCredit, fila STORE_CREDIT con origen tarjeta, y el detalle del REFUND la nombra aunque la venta sea de la mamá', async () => {
    const s = await seed({ card: true })

    const res = await POST(s, `/payments/${s.payments[0].id}/refund`, {
      amount: 20000,
      reason: 'RETURNED_GOODS',
      refundMethod: 'STORE_CREDIT',
      customerId: s.hija.id,
      idempotencyKey: llave(),
    })

    expect(res.status).toBe(201)
    expect(res.body.data).toMatchObject({
      amount: 200,
      storeCredit: {
        customerId: s.hija.id,
        customerName: 'Hija Prueba',
        amountCents: 20000,
        newBalanceCents: 20000,
        phoneLast4: expect.stringMatching(/^\d{4}$/),
        phoneMismatch: false,
      },
    })
    expect(res.body.data).not.toHaveProperty('abono')
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: res.body.data.refundId }, include: { tenderType: true } })
    expect(fila.tenderType?.systemKind).toBe('STORE_CREDIT')
    expect(fila.processorData).toMatchObject({ originalPaymentId: s.payments[0].id, originalMethod: 'CREDIT_CARD' })
    const sobre = await prisma.giftCard.findFirstOrThrow({ where: { venueId: s.venueId, customerId: s.hija.id } })
    expect(sobre.balance.toFixed(2)).toBe('200.00')
    expect(await prisma.giftCard.count({ where: { venueId: s.venueId, customerId: s.customer.id } })).toBe(0)

    const detalle = await GET(s, `/transactions/${res.body.data.refundId}`)
    expect(detalle.status).toBe(200)
    expect(detalle.body.transaction).toMatchObject({ storeCredit: { customerName: 'Hija Prueba', amountCents: 20000 } })
    const venta = await GET(s, `/transactions/${s.payments[0].id}`)
    expect(venta.body.transaction).toMatchObject({ storeCreditOption: { available: true } })
  })

  it('🔴 A envía, se pierde la respuesta, B reenvía con la misma llave → un solo reembolso, staffId de A, y la misma respuesta', async () => {
    const s = await seed()
    const body = { amount: 15000, reason: 'RETURNED_GOODS', refundMethod: 'STORE_CREDIT', customerId: s.hija.id, idempotencyKey: llave() }

    const deA = await POST(s, `/payments/${s.payments[0].id}/refund`, body, s.staffId)
    expect(deA.status).toBe(201)
    // La cajera B (otra sesión, CASHIER) reabre la venta y reenvía lo pendiente con la MISMA llave.
    const deB = await POST(s, `/payments/${s.payments[0].id}/refund`, body, s.seller.id)

    expect(deB.status).toBe(201)
    expect(deB.body.data.refundId).toBe(deA.body.data.refundId)
    expect(deB.body.data.storeCredit).toEqual(deA.body.data.storeCredit)
    const filas = await reembolsos(s)
    expect(filas).toHaveLength(1)
    expect(filas[0].processedById).toBe(s.staffId)
    const sobre = await prisma.giftCard.findFirstOrThrow({ where: { venueId: s.venueId, customerId: s.hija.id } })
    expect(sobre.balance.toFixed(2)).toBe('150.00')
    expect(await prisma.giftCardActivity.count({ where: { giftCardId: sobre.id } })).toBe(1)
    // La bitácora (doble de la integración) se escribe UNA vez: la repetición no vuelve a registrar.
    const bitacora = (logAction as jest.Mock).mock.calls.filter(
      ([p]) => p.action === 'REFUND_TO_STORE_CREDIT' && p.entityId === deA.body.data.refundId,
    )
    expect(bitacora).toHaveLength(1)
    expect(bitacora[0][0]).toMatchObject({ staffId: s.staffId, data: { customerId: s.hija.id, amount: 150 } })
  })

  it('el crédito de un Cambio REAL con raíz en tarjeta bancaria se pasa a saldo por la ruta del POS', async () => {
    const s = await seed({ card: true })
    const { exchange } = await createExchange(s.input())

    const res = await POST(s, `/payments/${exchange.paymentIds[0]}/refund`, {
      amount: 20000,
      reason: 'RETURNED_GOODS',
      refundMethod: 'STORE_CREDIT',
      customerId: s.customer.id,
      idempotencyKey: llave(),
    })

    expect(res.status).toBe(201)
    expect(res.body.data.storeCredit).toMatchObject({ customerId: s.customer.id, amountCents: 20000, newBalanceCents: 20000 })
  })

  it('🔴 hz:801a9cf9:D2: el pedido nunca llegó, lo rehacen por otro lado y luego confirman el viejo → 409 sin escribir otro; y lo ya hecho se sigue reconociendo', async () => {
    const s = await seed()
    const pago = s.payments[0].id
    const vistas = async () => (await GET(s, `/transactions/${pago}`)).body.transaction.devolucionesDelFolio
    const viejo = {
      amount: 15000,
      reason: 'RETURNED_GOODS',
      refundMethod: 'CASH',
      idempotencyKey: llave(),
      devolucionesDelFolioVistas: await vistas(),
    }
    expect(viejo.devolucionesDelFolioVistas).toEqual([])

    // Lo rehace otra caja: hoy el SERVIDOR no lo puede distinguir de «quiero devolver otros $150».
    const otro = { ...viejo, idempotencyKey: llave() }
    expect((await POST(s, `/payments/${pago}/refund`, otro)).status).toBe(201)

    const tarde = await POST(s, `/payments/${pago}/refund`, viejo)
    expect(tarde.status).toBe(409)
    expect(tarde.body.code).toBe('PACK_NEW_REFUND')
    expect(await reembolsos(s)).toHaveLength(1)

    // Lo que sí quedó escrito se reconoce por su llave, aunque su lista ya sea vieja.
    expect((await POST(s, `/payments/${pago}/refund`, otro)).status).toBe(201)
    expect(await reembolsos(s)).toHaveLength(1)

    // Con la venta releída se puede devolver más; y una app vieja, que no manda la lista, sigue igual.
    const alDia = { ...viejo, idempotencyKey: llave(), devolucionesDelFolioVistas: await vistas() }
    expect((await POST(s, `/payments/${pago}/refund`, alDia)).status).toBe(201)
    const appVieja = { ...viejo, amount: 5000, idempotencyKey: llave(), devolucionesDelFolioVistas: undefined }
    expect((await POST(s, `/payments/${pago}/refund`, appVieja)).status).toBe(201)
    expect(await reembolsos(s)).toHaveLength(3)
  })

  it('🔴 hz:801a9cf9:D2: de esa compra acaba de salir dinero y una caja vieja (sin lista) pasa lo mismo a saldo → 409, aunque confirme quien ya lo devolvió; la que lo vio, sí', async () => {
    const s = await seed()
    const ruta = `/payments/${s.payments[0].id}/refund`
    const aSaldo = (mas: object = {}, staffId = s.staffId) =>
      POST(
        s,
        ruta,
        { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'STORE_CREDIT', customerId: s.hija.id, idempotencyKey: llave(), ...mas },
        staffId,
      )
    await prisma.staffVenue.updateMany({ where: { venueId: s.venueId, staffId: s.seller.id }, data: { role: 'OWNER' } })
    const deOtra = { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'CASH', idempotencyKey: llave() }
    expect((await POST(s, ruta, deOtra, s.seller.id)).status).toBe(201)

    // La hoja vieja de otra cajera, y el envío perdido que confirma el mismo que ya lo rehízo.
    for (const quien of [s.staffId, s.seller.id]) {
      const vieja = await aSaldo({}, quien)
      expect([vieja.status, vieja.body.code]).toEqual([409, 'STORE_CREDIT_RECENT_REFUND'])
    }
    expect(await reembolsos(s)).toHaveLength(1)

    const vistas = (await GET(s, `/transactions/${s.payments[0].id}`)).body.transaction.devolucionesDelFolio
    expect((await aSaldo({ devolucionesDelFolioVistas: vistas })).status).toBe(201)
    await pasarLosTresMinutos(s.venueId)
    expect((await aSaldo()).status).toBe(201)
    expect(await reembolsos(s)).toHaveLength(3)
  })

  it.each([
    ['el mismo cobro que pagó el Cambio', undefined, 0],
    ['OTRO cobro de la venta original', [500, 500], 1],
    ['el cobro que dio el crédito, que soporte movió después a otra cuenta', undefined, 0],
  ])(
    '🔴 hz:801a9cf9:D2: tras un Cambio, lo devuelto en la cuenta original también cuenta en la nueva: %s',
    async (caso, payments, desde) => {
      const s = await seed({ quantity: 2, payments })
      const { exchange } = await createExchange(s.input())
      if (caso.includes('soporte')) {
        const otra = await prisma.order.create({
          data: { venueId: s.venueId, orderNumber: `OTRA-${Date.now()}`, subtotal: 1000, taxAmount: 0, total: 1000 },
        })
        await prisma.payment.update({ where: { id: s.payments[0].id }, data: { orderId: otra.id } })
      }
      const nueva = exchange.paymentIds[0]
      const vistas = async () => (await GET(s, `/transactions/${nueva}`)).body.transaction.devolucionesDelFolio
      const deAntes = await vistas()
      const desdeLaNueva = (mas: object = {}) =>
        POST(s, `/payments/${nueva}/refund`, {
          amount: 10000,
          reason: 'RETURNED_GOODS',
          refundMethod: 'STORE_CREDIT',
          customerId: s.hija.id,
          idempotencyKey: llave(),
          ...mas,
        })
      const enLaOriginal = { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'CASH', idempotencyKey: llave() }
      expect((await POST(s, `/payments/${s.payments[desde].id}/refund`, enLaOriginal)).status).toBe(201)

      const sinLista = await desdeLaNueva()
      expect([sinLista.status, sinLista.body.code]).toEqual([409, 'STORE_CREDIT_RECENT_REFUND'])
      const conLaDeAntes = await desdeLaNueva({ devolucionesDelFolioVistas: deAntes })
      expect([conLaDeAntes.status, conLaDeAntes.body.details?.originalCode ?? conLaDeAntes.body.code]).toEqual([409, 'PACK_NEW_REFUND'])
      expect((await desdeLaNueva({ devolucionesDelFolioVistas: await vistas() })).status).toBe(201)
    },
  )

  it('🔴 hz:801a9cf9:D2: también si lo rehacen desde OTRO cobro de la cuenta (1 de 2 piezas iguales), completa o repartida → 409 sin escribir otro', async () => {
    const s = await seed({ list: 400, quantity: 2, payments: [400, 400] })
    const [a, b] = s.payments.map(p => p.id)
    const vistas = (await GET(s, `/transactions/${a}`)).body.transaction.devolucionesDelFolio
    expect(vistas).toEqual([])
    const unaPieza = { items: [{ orderItemId: s.order.items[0].id, quantity: 1 }], reason: 'RETURNED_GOODS', refundMethod: 'CASH' }
    const desdeA = { ...unaPieza, idempotencyKey: llave(), devolucionesDelFolioVistas: vistas }

    // La caja B devuelve esa pieza desde el otro cobro; la A confirma la suya, que nunca había llegado.
    expect((await POST(s, `/payments/${b}/refund`, { ...desdeA, idempotencyKey: llave() })).status).toBe(201)
    const tarde = await POST(s, `/payments/${a}/refund`, desdeA)
    expect([tarde.status, tarde.body.code]).toEqual([409, 'PACK_NEW_REFUND'])

    // Repartida, aunque el cobro abierto no ponga nada: se mira una vez, antes de escribir, y sus propias filas no la frenan.
    const partes = [{ paymentId: a, saleCents: 40000, tipCents: 0 }]
    const repartida = { ...unaPieza, refundMethod: undefined, idempotencyKey: llave(), parts: partes, devolucionesDelFolioVistas: vistas }
    const otra = await POST(s, `/payments/${b}/refund`, repartida)
    expect([otra.status, otra.body.code]).toEqual([409, 'PACK_NEW_REFUND'])
    expect(await reembolsos(s)).toHaveLength(1)

    const alDia = (await GET(s, `/transactions/${a}`)).body.transaction.devolucionesDelFolio
    expect(alDia).toEqual((await reembolsos(s)).map(r => r.id))
    expect((await POST(s, `/payments/${b}/refund`, { ...repartida, devolucionesDelFolioVistas: alDia })).status).toBe(201)
    expect(await reembolsos(s)).toHaveLength(2)
  })

  it('🔴 hz:801a9cf9:D2: una repartida entre dos cobros no se frena con su propia primera fila', async () => {
    const s = await seed({ list: 800, payments: [300, 500] })
    const [a, b] = s.payments.map(p => p.id)
    const r = await POST(s, `/payments/${a}/refund`, {
      items: [{ orderItemId: s.order.items[0].id, quantity: 1 }],
      reason: 'RETURNED_GOODS',
      idempotencyKey: llave(),
      parts: [
        { paymentId: a, saleCents: 30000, tipCents: 0 },
        { paymentId: b, saleCents: 50000, tipCents: 0 },
      ],
      devolucionesDelFolioVistas: [],
    })
    expect([r.status, r.body.code]).toEqual([201, undefined])
    expect(await reembolsos(s)).toHaveLength(2)
  })

  it('🔴 hz:801a9cf9:D2: con la tarjeta de la cuenta abierta en la terminal, el efectivo de otro cobro espera; una app vieja sigue igual', async () => {
    const s = await seed({ list: 800, payments: [300, 500] })
    const [efectivo, tarjeta] = s.payments.map(p => p.id)
    const cuerpo = { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'CASH' }
    marcarDevolucionEnTerminal(tarjeta)
    const r = await POST(s, `/payments/${efectivo}/refund`, { ...cuerpo, idempotencyKey: llave(), devolucionesDelFolioVistas: [] })
    expect([r.status, r.body.code]).toEqual([409, 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS'])
    expect(await reembolsos(s)).toHaveLength(0)
    expect((await POST(s, `/payments/${efectivo}/refund`, { ...cuerpo, idempotencyKey: llave() })).status).toBe(201)

    olvidarDevolucionEnTerminal(tarjeta)
    const vistas = (await reembolsos(s)).map(p => p.id)
    const despues = { ...cuerpo, idempotencyKey: llave(), devolucionesDelFolioVistas: vistas }
    expect((await POST(s, `/payments/${efectivo}/refund`, despues)).status).toBe(201)
  })

  describe('«Sólo saldo a favor»', () => {
    it('devolución de mercancía en efectivo de una app nueva → 400 STORE_CREDIT_ONLY sin escribir; con «es por defecto» → 201', async () => {
      const s = await seed()
      await soloSaldo(s)

      const nueva = await POST(
        s,
        `/payments/${s.payments[0].id}/refund`,
        { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'CASH' },
        s.staffId,
        APP_NUEVA,
      )
      expect(nueva.status).toBe(400)
      expect(nueva.body).toMatchObject({ code: 'STORE_CREDIT_ONLY', message: expect.stringContaining('sólo como saldo a favor') })
      expect(await reembolsos(s)).toHaveLength(0)

      const defecto = await POST(
        s,
        `/payments/${s.payments[0].id}/refund`,
        { amount: 10000, reason: 'RETURNED_GOODS', refundMethod: 'CASH', defective: true },
        s.staffId,
        APP_NUEVA,
      )
      expect(defecto.status).toBe(201)
      expect(await reembolsos(s)).toHaveLength(1)
    })

    it('D1: un POS publicado que no sabe del interruptor (sin cabeceras, o ANDROID 95) devuelve en efectivo como antes', async () => {
      const s = await seed()
      await soloSaldo(s)

      const sinCabeceras = await POST(s, `/payments/${s.payments[0].id}/refund`, {
        amount: 5000,
        reason: 'RETURNED_GOODS',
        refundMethod: 'CASH',
      })
      expect(sinCabeceras.status).toBe(201)
      const android95 = await POST(
        s,
        `/payments/${s.payments[0].id}/refund`,
        { amount: 5000, reason: 'RETURNED_GOODS', refundMethod: 'CASH' },
        s.staffId,
        { 'x-device-platform': 'ANDROID', 'x-app-version-code': '95' },
      )
      expect(android95.status).toBe(201)
      expect(await reembolsos(s)).toHaveLength(2)
    })

    it('el registro tardío de lo que la terminal YA devolvió se acepta aunque haya sólo saldo', async () => {
      const s = await seed({ card: true })
      await soloSaldo(s)

      const r = await recordRefund(
        s.venueId,
        {
          venueId: s.venueId,
          originalPaymentId: s.payments[0].id,
          originalOrderId: s.order.id,
          amount: 20000,
          reason: 'CUSTOMER_REQUEST',
          merchantAccountId: s.payments[0].merchantAccountId,
          authorizationNumber: 'AUT-SOLO-SALDO',
          referenceNumber: 'REF-SOLO-SALDO',
          isPartialRefund: true,
          currency: 'MXN',
          processor: 'angelpay',
          idempotencyKey: `${s.venueId}-terminal-solo-saldo`,
        } as Parameters<typeof recordRefund>[1],
        s.staffId,
      )

      expect(r).toBeTruthy()
      const filas = await reembolsos(s)
      expect(filas).toHaveLength(1)
      expect(filas[0].amount.toNumber()).toBe(-200)
    })
  })
})
