/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 14: el escritor común de devoluciones respeta el tope del paquete
 * (diseño §3.3). Folio de $1,100 con tarjeta: shake $100 + paquete $1,000 entregado ⇒ tope $100 (lo que conserva la cuenta menos lo
 * que el paquete todavía pide). El panel va por el servicio; el Reembolso del POS, por su ruta HTTP real, como lo manda ANDROID.
 * Una cuenta sin renglón de paquete devuelve exactamente como hoy.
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

import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { issueRefund, writeRefundInTx, type CobroBloqueado, type IssueRefundInput } from '@/services/dashboard/refund.dashboard.service'
import { errorDePaquete, textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { CREDIT_PACK_UNBACKED, llaveDelCasoDelPaquete } from '@/services/creditPacks/paqueteEnElFolio'
import type { TxConReintento } from '@/utils/serializableRetry'
import { issuePosRefund } from '@/services/storeCredit/storeCreditRefund.service'
import * as libretaDeSaldos from '@/services/giftCards/giftCardLedger'
import * as cajaDeLaGaveta from '@/services/shared/cashDrawerPosting'
import * as turnos from '@/services/shared/paymentShiftClaim'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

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

const D = (n: number | string) => new Prisma.Decimal(n)
const RESERVADO = textoDePaquete('PACK_MONEY_RESERVED')

let venueId = ''
let organizationId = ''
let staffId = ''
let clienta = ''
let packId = ''
let yogaId = ''
let shakeId = ''
let pesasId = ''
let promocionId = ''
let merchantId = ''

beforeAll(async () => {
  ;({ venueId, staffId, organizationId } = await crearNegocioDePrueba('d18-tope'))
  await prisma.staffVenue.updateMany({ where: { venueId, staffId }, data: { role: 'OWNER' } })
  clienta = (
    await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Prueba', phone: `55${String(Date.now()).slice(-8)}` } })
  ).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${cuid()}` } })
  const producto = (sku: string, name: string, price: number, extra: object = {}) =>
    prisma.product.create({ data: { venueId, sku: `${sku}-${cuid()}`, name, categoryId: categoria.id, price: D(price), ...extra } })
  shakeId = (await producto('SH', 'Shake', 100)).id
  pesasId = (await producto('PE', 'Pesas', 1000)).id
  yogaId = (await producto('YO', 'Yoga', 200, { type: 'CLASS' })).id
  packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yogaId, quantity: 10 }] } },
    })
  ).id
  promocionId = (
    await prisma.promotion.create({ data: { venueId, name: 'Dúo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL', priceCents: 20000 } })
  ).id
  merchantId = (
    await prisma.merchantAccount.create({
      data: {
        provider: {
          connectOrCreate: {
            where: { code: 'ANGELPAY' },
            create: { code: 'ANGELPAY', name: 'AngelPay', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
          },
        },
        externalMerchantId: `${venueId}-tarjeta`,
        alias: 'Tarjeta de prueba',
        credentialsEncrypted: {},
      },
    })
  ).id
})

afterAll(async () => {
  const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
  if (venueId) {
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.transactionCost.deleteMany({ where: { payment: { venueId } } }))
    await step(() => limpiarNegocioDePrueba(venueId))
    await step(() => prisma.promotion.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  }
  await step(() => prisma.merchantAccount.deleteMany({ where: { id: merchantId } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: organizationId } }))
  await prisma.$disconnect()
})

interface Folio {
  orderId: string
  paquete: string | null
  shake: string
  pesas: string | null
  promo: string[]
  cobros: string[]
}

/**
 * Un folio pagado con tarjeta: paquete de $1,000 entregado (compra ACTIVE) y shake de $100. `paquete: false` pone unas pesas de $1,000
 * en su lugar (una venta sin paquete); `promocion` agrega dos renglones de una promoción de $200. Cada cobro lleva `propina`.
 */
async function folio(o: { paquete?: boolean; shake?: boolean; propina?: number; cobros?: number[]; promocion?: boolean } = {}) {
  const conPaquete = o.paquete !== false
  const conShake = o.shake !== false
  const total = 1000 + (conShake ? 100 : 0) + (o.promocion ? 200 : 0)
  const cobros = o.cobros ?? [total]
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      originSystem: 'AVOQADO',
      type: 'TAKEOUT',
      customerId: clienta,
      createdById: staffId,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: D(total),
      taxAmount: D(0),
      total: D(total),
      paidAmount: D(cobros.reduce((a, b) => a + b, 0)),
      remainingBalance: D(0),
    },
  })
  const renglon = (data: Record<string, unknown>) =>
    prisma.orderItem.create({ data: { orderId: orden.id, quantity: 1, taxAmount: D(0), ...data } as Prisma.OrderItemUncheckedCreateInput })
  const paquete = conPaquete
    ? (await renglon({ productId: null, productName: '10 clases', unitPrice: D(1000), total: D(1000), sequence: 0, creditPackId: packId }))
        .id
    : null
  const pesas = conPaquete
    ? null
    : (await renglon({ productId: pesasId, productName: 'Pesas', unitPrice: D(1000), total: D(1000), sequence: 0 })).id
  const shake = conShake
    ? (await renglon({ productId: shakeId, productName: 'Shake', unitPrice: D(100), total: D(100), sequence: 1 })).id
    : ''
  const promo: string[] = []
  if (o.promocion) {
    const op = await prisma.orderPromotion.create({
      data: {
        orderId: orden.id,
        promotionId: promocionId,
        instanceId: randomUUID(),
        snapshotJson: {},
        grossCents: 20000,
        discountCents: 0,
        netCents: 20000,
      },
    })
    for (const [i, n] of ['Galleta', 'Café'].entries())
      promo.push(
        (await renglon({ productId: shakeId, productName: n, unitPrice: D(100), total: D(100), sequence: 2 + i, orderPromotionId: op.id }))
          .id,
      )
  }
  if (paquete) {
    await prisma.creditPackPurchase.create({
      data: { venueId, customerId: clienta, creditPackId: packId, amountPaid: D(1000), orderItemId: paquete, status: 'ACTIVE' },
    })
  }
  const ids: string[] = []
  for (const pesos of cobros) {
    const tip = o.propina ?? 0
    ids.push(
      (
        await prisma.payment.create({
          data: {
            venueId,
            orderId: orden.id,
            amount: D(pesos),
            tipAmount: D(tip),
            netAmount: D(pesos + tip),
            feeAmount: D(0),
            feePercentage: D(0),
            method: 'CREDIT_CARD',
            source: 'TPV',
            fundsFlow: 'AVOQADO_PROCESSED',
            merchantAccountId: merchantId,
            status: 'COMPLETED',
            type: 'REGULAR',
            splitType: 'FULLPAYMENT',
            processedById: staffId,
          },
        })
      ).id,
    )
  }
  return { orderId: orden.id, paquete, shake, pesas, promo, cobros: ids } satisfies Folio
}

/** La terminal ya devolvió `pesos` de ese cobro por importe (su fila REFUND, como la anota la TPV). */
async function terminalDevolvio(f: Folio, pesos: number) {
  return prisma.payment.create({
    data: {
      venueId,
      orderId: f.orderId,
      amount: D(-pesos),
      tipAmount: D(0),
      netAmount: D(-pesos),
      feeAmount: D(0),
      feePercentage: D(0),
      method: 'CREDIT_CARD',
      source: 'TPV',
      status: 'COMPLETED',
      type: 'REFUND',
      processorData: { originalPaymentId: f.cobros[0] },
    },
  })
}

const reembolsos = (f: Folio) =>
  prisma.payment.findMany({ where: { venueId, orderId: f.orderId, type: 'REFUND' }, orderBy: { createdAt: 'asc' }, take: 20 })
const cents = (d: Prisma.Decimal) => d.mul(100).toNumber()
const panel = (input: Partial<IssueRefundInput> & { paymentId: string }) =>
  issueRefund({ venueId, reason: 'RETURNED_GOODS', staffId, ...input } as IssueRefundInput)
const ANDROID = { 'x-device-platform': 'ANDROID', 'x-app-version-code': '96' }
const pos = (paymentId: string, body: object, extra: Record<string, string> = ANDROID) =>
  request(app)
    .post(`/api/v1/mobile/venues/${venueId}/payments/${paymentId}/refund`)
    .set({ 'x-test-actor': staffId, 'x-test-role': 'OWNER', 'x-device-id': 'caja-tope-1', ...extra })
    .send(body)
const casoDe = (f: Folio) =>
  prisma.moneyAnomaly.findMany({ where: { stripeEventId: llaveDelCasoDelPaquete(f.orderId), category: CREDIT_PACK_UNBACKED }, take: 5 })
const compraDe = (f: Folio) => prisma.creditPackPurchase.findFirstOrThrow({ where: { venueId, orderItemId: f.paquete! } })

/** «Devolver paquete» como lo arma la puerta (Task 19): el gancho retira la compra; las devoluciones vistas, las de ahora. */
async function puerta(f: Folio, amountCents: number, o: { paymentId?: string; vistas?: string[]; gancho?: jest.Mock } = {}) {
  const vistas = o.vistas ?? (await reembolsos(f)).map(r => r.id)
  const gancho =
    o.gancho ??
    jest.fn(async (tx: Prisma.TransactionClient) => {
      await tx.creditPackPurchase.updateMany({
        where: { venueId, orderItemId: f.paquete! },
        data: { status: 'REFUNDED', refundDecision: { origen: 'PUERTA' } },
      })
    })
  const r = await issueRefund({
    venueId,
    paymentId: o.paymentId ?? f.cobros[0],
    reason: 'RETURNED_GOODS',
    staffId,
    note: 'Devolver paquete',
    paquete: { orderItemId: f.paquete!, amountCents, devolucionesDelFolioVistas: vistas, bajoCandado: gancho },
  })
  return { r, gancho }
}

/** El escritor común llamado directo, como «Ya se devolvió por fuera» (Task 20) o cualquier otro escritor. */
const directo = (f: Folio, extra: Partial<Parameters<typeof writeRefundInTx>[1]> & { salesRefundCents: number }) =>
  prisma.$transaction(tx =>
    writeRefundInTx(
      tx as unknown as TxConReintento,
      {
        originalPaymentId: f.cobros[0],
        venueId,
        tipRefundCents: 0,
        refundedItems: [],
        reason: 'RETURNED_GOODS',
        staffId,
        tenderCommission: 'NONE',
        shift: 'CLAIM_LIVE',
        provenance: 'MANUAL',
        ...extra,
      } as Parameters<typeof writeRefundInTx>[1],
    ),
  )

describe('el escritor común respeta el tope del paquete', () => {
  it('devolver $100 pasa; $101 → PACK_MONEY_RESERVED y no escribe nada', async () => {
    const f = await folio()

    await expect(panel({ paymentId: f.cobros[0], amount: 10100 })).rejects.toMatchObject({
      statusCode: 400,
      code: 'PACK_MONEY_RESERVED',
      message: RESERVADO,
    })
    expect(await reembolsos(f)).toHaveLength(0)
    const intacto = await prisma.payment.findUniqueOrThrow({ where: { id: f.cobros[0] } })
    expect((intacto.processorData as Record<string, unknown> | null)?.refundedAmountCents).toBeUndefined()

    const ok = await panel({ paymentId: f.cobros[0], amount: 10000 })
    expect(ok.amount).toBe(100)
    const [fila] = await reembolsos(f)
    expect(cents(fila.amount)).toBe(-10000)
    expect(cents(fila.tipAmount)).toBe(0)
    expect(fila.processorData).not.toHaveProperty('dePaquete')
    // Ya no queda venta fuera del paquete: un peso más tampoco sale.
    await expect(panel({ paymentId: f.cobros[0], amount: 100 })).rejects.toMatchObject({ code: 'PACK_MONEY_RESERVED' })
    expect((await compraDe(f)).status).toBe('ACTIVE')
  })

  it('R14: un intento rechazado no deja guardada su llave; la misma llave con otro importe pasa', async () => {
    const f = await folio()
    const llave = `panel-${randomUUID().slice(0, 12)}`

    await expect(panel({ paymentId: f.cobros[0], amount: 110000, idempotencyKey: llave })).rejects.toMatchObject({
      code: 'PACK_MONEY_RESERVED',
    })
    expect(await prisma.payment.findFirst({ where: { venueId, idempotencyKey: llave } })).toBeNull()

    const ok = await panel({ paymentId: f.cobros[0], amount: 10000, idempotencyKey: llave })
    expect(ok.amount).toBe(100)
  })

  it('POS: por renglones el paquete, tras un reintegro parcial de la puerta → PACK_MONEY_RESERVED (no «cantidad agotada»)', async () => {
    const f = await folio()
    await puerta(f, 70000)
    expect(await reembolsos(f)).toHaveLength(1)

    const res = await pos(f.cobros[0], { items: [{ orderItemId: f.paquete, quantity: 1 }], reason: 'RETURNED_GOODS' })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'PACK_MONEY_RESERVED', message: RESERVADO })
    expect(await reembolsos(f)).toHaveLength(1)
  })

  it('panel: el paquete y sólo una parte de una promoción del mismo folio → PACK_MONEY_RESERVED (no «Una promoción se reembolsa completa»)', async () => {
    const f = await folio({ promocion: true })

    await expect(
      panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.paquete! }, { orderItemId: f.promo[0] }] }),
    ).rejects.toMatchObject({ code: 'PACK_MONEY_RESERVED', message: RESERVADO })
    // Sin el paquete, la misma promoción a medias contesta lo de hoy.
    await expect(panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.promo[0] }] })).rejects.toMatchObject({
      message: 'Una promoción se reembolsa completa. Selecciona todos sus productos o ninguno.',
    })
    expect(await reembolsos(f)).toHaveLength(0)
  })

  it('POS: lo mismo a saldo a favor → 4xx STORE_CREDIT_REJECTED con el mismo mensaje y details.originalCode PACK_MONEY_RESERVED', async () => {
    const f = await folio()

    const res = await pos(f.cobros[0], {
      items: [{ orderItemId: f.paquete, quantity: 1 }],
      reason: 'RETURNED_GOODS',
      refundMethod: 'STORE_CREDIT',
      customerId: clienta,
      idempotencyKey: `pos-saldo-${randomUUID().slice(0, 12)}`,
    })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'STORE_CREDIT_REJECTED', message: RESERVADO, details: { originalCode: 'PACK_MONEY_RESERVED' } })
    expect(await reembolsos(f)).toHaveLength(0)
    expect(await prisma.giftCard.count({ where: { venueId, customerId: clienta } })).toBe(0)
  })

  it('por renglones nombrando el paquete → PACK_MONEY_RESERVED; el shake por renglones pasa', async () => {
    const f = await folio()

    await expect(panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.paquete! }] })).rejects.toMatchObject({
      code: 'PACK_MONEY_RESERVED',
    })
    expect(await reembolsos(f)).toHaveLength(0)

    const ok = await panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.shake }] })
    expect(ok.amount).toBe(100)
  })

  it('folio cobrado dos veces ($2,200): devolver $1,100 pasa y el paquete queda', async () => {
    const f = await folio({ cobros: [1100, 1100] })

    const ok = await panel({ paymentId: f.cobros[1], amount: 110000 })

    expect(ok.amount).toBe(1100)
    expect((await compraDe(f)).status).toBe('ACTIVE')
    expect(await casoDe(f)).toHaveLength(0)
    // Ahora conserva $1,100 y el paquete pide $1,000: del otro cobro sólo salen $100.
    await expect(panel({ paymentId: f.cobros[0], amount: 10100 })).rejects.toMatchObject({ code: 'PACK_MONEY_RESERVED' })
  })

  it('regla rota (la terminal devolvió $1,000): ninguna venta sale; la propina pendiente sí, y el caso de la cuenta se abre', async () => {
    const f = await folio({ propina: 20 })
    await terminalDevolvio(f, 1000)

    await expect(panel({ paymentId: f.cobros[0], amount: 2100 })).rejects.toMatchObject({ code: 'PACK_MONEY_RESERVED' })
    await expect(panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.shake }] })).rejects.toMatchObject({
      code: 'PACK_MONEY_RESERVED',
    })
    expect(await reembolsos(f)).toHaveLength(1)

    const ok = await panel({ paymentId: f.cobros[0], amount: 2000 })
    expect(ok.amount).toBe(20)
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: ok.refundId } })
    expect(cents(fila.amount)).toBe(0)
    expect(cents(fila.tipAmount)).toBe(-2000)
    // El escritor recalcula el caso con su asiento ya escrito: la regla seguía rota.
    const [caso] = await casoDe(f)
    expect(caso).toMatchObject({ venueId, resolvedAt: null })
    expect(caso.amount?.toFixed(2)).toBe('900.00')
  })

  it('«Incluir propina» con sólo propina fuera del paquete: $20 salen como propina', async () => {
    const f = await folio({ shake: false, propina: 20 })

    // ANDROID con «Incluir propina» marcada manda el importe sin decir la propina: el reparto proporcional.
    const res = await pos(f.cobros[0], { amount: 2000, reason: 'RETURNED_GOODS' })

    expect(res.status).toBe(201)
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: res.body.data.refundId } })
    expect(cents(fila.amount)).toBe(0)
    expect(cents(fila.tipAmount)).toBe(-2000)
  })

  it('tipRefundCents explícito con venta > tope → PACK_MONEY_RESERVED; tipRefundCents 0 explícito se respeta', async () => {
    const f = await folio({ propina: 20 })

    await expect(panel({ paymentId: f.cobros[0], amount: 12000, tipRefundCents: 0 })).rejects.toMatchObject({
      code: 'PACK_MONEY_RESERVED',
    })
    expect(await reembolsos(f)).toHaveLength(0)

    const ok = await panel({ paymentId: f.cobros[0], amount: 10000, tipRefundCents: 0 })
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: ok.refundId } })
    expect(cents(fila.amount)).toBe(-10000)
    expect(cents(fila.tipAmount)).toBe(0)
  })

  it('POS viejo manda $120 sin propina en cobro con $100 de venta devolvible y $20 de propina → $100 + $20', async () => {
    const f = await folio({ propina: 20 })

    const res = await pos(f.cobros[0], { amount: 12000, reason: 'RETURNED_GOODS' }, {})

    expect(res.status).toBe(201)
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: res.body.data.refundId } })
    expect(cents(fila.amount)).toBe(-10000)
    expect(cents(fila.tipAmount)).toBe(-2000)
  })

  it('una cuenta sin paquete devuelve exactamente como hoy', async () => {
    const f = await folio({ paquete: false, propina: 20 })

    // Reparto proporcional de siempre: $101 sobre $1,100 + $20 → $1.80 de propina.
    const uno = await panel({ paymentId: f.cobros[0], amount: 10100 })
    const filaUno = await prisma.payment.findUniqueOrThrow({ where: { id: uno.refundId } })
    expect(cents(filaUno.amount)).toBe(-9920)
    expect(cents(filaUno.tipAmount)).toBe(-180)
    // Por renglones, el de $1,000 completo.
    const dos = await panel({ paymentId: f.cobros[0], items: [{ orderItemId: f.pesas! }] })
    expect(dos.amount).toBe(1000)
    // Y el rechazo de hoy cuando ya no cabe en el cobro.
    await expect(panel({ paymentId: f.cobros[0], amount: 5000 })).rejects.toMatchObject({
      message: 'No se puede devolver $50.00: de este cobro sólo quedan $19.00 por devolver.',
    })
    for (const fila of await reembolsos(f)) expect(fila.processorData).not.toHaveProperty('dePaquete')
    expect(await casoDe(f)).toHaveLength(0)
  })
})

describe('el contrato de la puerta (paquete, dePuerta, sinRecalcularPaquete)', () => {
  it('«Devolver paquete»: todo venta por el renglón, cantidad 1, marca PUERTA y gancho una vez; «Devolver más» lleva cantidad 0', async () => {
    const f = await folio({ propina: 20 })
    const asientosAlCorrer: number[] = []
    const gancho = jest.fn(async (tx: Prisma.TransactionClient, cobro: CobroBloqueado) => {
      expect(cobro.original.id).toBe(f.cobros[0])
      // Corre con la cuenta bloqueada y ANTES de escribir el asiento.
      asientosAlCorrer.push(await tx.payment.count({ where: { venueId, orderId: f.orderId, type: 'REFUND' } }))
      await tx.creditPackPurchase.updateMany({ where: { venueId, orderItemId: f.paquete! }, data: { status: 'REFUNDED' } })
    })

    const { r } = await puerta(f, 70000, { gancho })

    expect(gancho).toHaveBeenCalledTimes(1)
    expect(asientosAlCorrer).toEqual([0])
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(cents(fila.amount)).toBe(-70000)
    expect(cents(fila.tipAmount)).toBe(0)
    expect(fila.processorData).toMatchObject({
      dePaquete: 'PUERTA',
      note: 'Devolver paquete',
      refundedItems: [{ orderItemId: f.paquete, quantity: 1, amountCents: 70000 }],
    })
    expect((await compraDe(f)).status).toBe('REFUNDED')

    const mas = await puerta(f, 30000)
    const filaMas = await prisma.payment.findUniqueOrThrow({ where: { id: mas.r.refundId } })
    expect(filaMas.processorData).toMatchObject({
      dePaquete: 'PUERTA',
      refundedItems: [{ orderItemId: f.paquete, quantity: 0, amountCents: 30000 }],
    })

    // Al renglón ya no le queda nada.
    await expect(puerta(f, 100)).rejects.toMatchObject({ code: 'PACK_ALREADY_REFUNDED', statusCode: 409 })
  })

  it('otra devolución mientras la hoja estaba abierta → PACK_NEW_REFUND antes que PACK_OVER_LINE, sin llamar al gancho', async () => {
    const f = await folio()
    await terminalDevolvio(f, 50)
    const gancho = jest.fn()

    await expect(puerta(f, 200000, { vistas: [], gancho })).rejects.toMatchObject({ code: 'PACK_NEW_REFUND', statusCode: 409 })
    expect(gancho).not.toHaveBeenCalled()
    expect(await reembolsos(f)).toHaveLength(1)
  })

  it('lo que no cabe → PACK_OVER_LINE con lo que sí (al cobro le quedan $600), con el importe en details sin «$»', async () => {
    const f = await folio({ cobros: [600, 500] })

    await expect(puerta(f, 70000)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PACK_OVER_LINE',
      message: 'A este paquete sólo le quedan $600.00 por devolver.',
      details: { n: '600.00' },
    })
    expect(await reembolsos(f)).toHaveLength(0)
    expect((await compraDe(f)).status).toBe('ACTIVE')
  })

  it('si el gancho lanza (o lo de después), no queda nada escrito: ni la compra retirada ni el asiento', async () => {
    const f = await folio()
    const gancho = jest.fn(async (tx: Prisma.TransactionClient) => {
      await tx.creditPackPurchase.updateMany({ where: { venueId, orderItemId: f.paquete! }, data: { status: 'REFUNDED' } })
      throw errorDePaquete('PACK_CLASSES_CHANGED')
    })

    await expect(puerta(f, 50000, { gancho })).rejects.toMatchObject({ code: 'PACK_CLASSES_CHANGED' })
    expect(await reembolsos(f)).toHaveLength(0)
    expect((await compraDe(f)).status).toBe('ACTIVE')
  })

  it('el renglón de paquete de otra cuenta → 404', async () => {
    const f = await folio()
    const otro = await folio()

    await expect(
      issueRefund({
        venueId,
        paymentId: f.cobros[0],
        reason: 'RETURNED_GOODS',
        staffId,
        paquete: { orderItemId: otro.paquete!, amountCents: 10000, devolucionesDelFolioVistas: [], bajoCandado: jest.fn() },
      }),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('un «paquete» sin su gancho (copiado de un cuerpo HTTP) no entra', async () => {
    const f = await folio()

    await expect(
      issueRefund({
        venueId,
        paymentId: f.cobros[0],
        reason: 'RETURNED_GOODS',
        staffId,
        paquete: { orderItemId: f.paquete!, amountCents: 10000, devolucionesDelFolioVistas: [] } as never,
      }),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await reembolsos(f)).toHaveLength(0)
  })

  it('escritor directo: el renglón del paquete sin la puerta → PACK_MONEY_RESERVED; con dePuerta pasa, POR_FUERA, la unidad 1 y luego 0, y sinRecalcularPaquete no toca el caso', async () => {
    const f = await folio()
    const pk = (amountCents: number) => [{ orderItemId: f.paquete!, quantity: 1, amountCents }]

    await expect(directo(f, { salesRefundCents: 5000, refundedItems: pk(5000) })).rejects.toMatchObject({ code: 'PACK_MONEY_RESERVED' })

    // Por importe y sin recalcular: pasa del tope (lo trae su propio tope) y el caso no se toca aunque la regla quede rota.
    const porImporte = await directo(f, { salesRefundCents: 100000, dePuerta: true, sinRecalcularPaquete: true })
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: porImporte.refundPaymentId } })).processorData).toMatchObject({
      dePaquete: 'POR_FUERA',
    })
    expect(await casoDe(f)).toHaveLength(0)

    const primero = await directo(f, { salesRefundCents: 5000, refundedItems: pk(5000), dePuerta: true })
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: primero.refundPaymentId } })).processorData).toMatchObject({
      dePaquete: 'POR_FUERA',
      refundedItems: [{ orderItemId: f.paquete, quantity: 1, amountCents: 5000 }],
    })
    // Éste sí recalcula: conserva $50 y el paquete todavía pide $950 → el caso se abre con su faltante.
    const [caso] = await casoDe(f)
    expect(caso.amount?.toFixed(2)).toBe('900.00')

    const segundo = await directo(f, { salesRefundCents: 1000, refundedItems: pk(1000), dePuerta: true })
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: segundo.refundPaymentId } })).processorData).toMatchObject({
      refundedItems: [{ orderItemId: f.paquete, quantity: 0, amountCents: 1000 }],
    })
  })

  /** Una clienta con su sobre de saldo a favor ya abierto: nace de devolverle $100 de otro folio sin paquete. */
  async function clientaConSobre() {
    const customerId = (
      await prisma.customer.create({
        data: { venueId, firstName: 'Eva', lastName: 'Prueba', phone: `55${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` },
      })
    ).id
    const otra = await folio({ paquete: false })
    await issuePosRefund({
      venueId,
      paymentId: otra.cobros[0],
      amount: 10000,
      reason: 'RETURNED_GOODS',
      staffId,
      refundMethod: 'STORE_CREDIT',
      customerId,
      idempotencyKey: `abre-sobre-${randomUUID().slice(0, 12)}`,
    })
    return { customerId, sobre: await prisma.giftCard.findFirstOrThrow({ where: { venueId, customerId } }) }
  }

  it.each([
    ['bloqueado', { status: 'BLOCKED' as const }, 'STORE_CREDIT_CARD_BLOCKED'],
    ['que pasaría de su tope', { balance: D(9900) }, 'STORE_CREDIT_OVER_CAP'],
  ])('a saldo a favor con el sobre %s → no queda nada: ni asiento, ni clase retirada, ni llave', async (_caso, data, code) => {
    const { customerId, sobre } = await clientaConSobre()
    await prisma.giftCard.update({ where: { id: sobre.id }, data })
    const f = await folio()
    const compra = await compraDe(f)
    await prisma.creditItemBalance.create({
      data: { creditPackPurchaseId: compra.id, productId: yogaId, originalQuantity: 10, remainingQuantity: 10 },
    })
    const llave = `puerta-${randomUUID()}`
    // El gancho retira de verdad (clases y compra) y termina bien: lo que falla es el abono, que va DESPUÉS del asiento.
    const gancho = jest.fn(async (tx: Prisma.TransactionClient) => {
      await tx.creditItemBalance.updateMany({ where: { creditPackPurchaseId: compra.id }, data: { remainingQuantity: 0 } })
      await tx.creditPackPurchase.update({ where: { id: compra.id }, data: { status: 'REFUNDED' } })
    })

    await expect(
      issuePosRefund({
        venueId,
        paymentId: f.cobros[0],
        reason: 'RETURNED_GOODS',
        staffId,
        refundMethod: 'STORE_CREDIT',
        customerId,
        idempotencyKey: llave,
        paquete: { orderItemId: f.paquete!, amountCents: 70000, devolucionesDelFolioVistas: [], bajoCandado: gancho },
      }),
    ).rejects.toMatchObject({ code })

    expect(gancho).toHaveBeenCalledTimes(1)
    expect(await reembolsos(f)).toHaveLength(0)
    expect(await prisma.payment.findFirst({ where: { venueId, idempotencyKey: llave } })).toBeNull()
    expect((await compraDe(f)).status).toBe('ACTIVE')
    expect(await prisma.creditItemBalance.findFirstOrThrow({ where: { creditPackPurchaseId: compra.id } })).toMatchObject({
      remainingQuantity: 10,
    })
    const cobro = await prisma.payment.findUniqueOrThrow({ where: { id: f.cobros[0] } })
    expect((cobro.processorData as Record<string, unknown> | null)?.refundedAmountCents).toBeUndefined()
    expect(await prisma.giftCardActivity.count({ where: { giftCardId: sobre.id } })).toBe(1)
  })

  describe('el lugar del gancho: después del sobre y de la gaveta, antes del turno', () => {
    afterEach(() => jest.restoreAllMocks())

    /** Anota en qué orden corren las funciones REALES: el sobre y la gaveta cuando ya se tomaron; el turno, cuando se va a pedir. */
    function espiarElOrden() {
      const orden: string[] = []
      const { prepararSobreDeSaldoAFavorEnTx } = libretaDeSaldos
      const { cajaParaDevolverEnTx } = cajaDeLaGaveta
      const { claimShiftForRefund } = turnos
      jest.spyOn(libretaDeSaldos, 'prepararSobreDeSaldoAFavorEnTx').mockImplementation(async (...a) => {
        const sobre = await prepararSobreDeSaldoAFavorEnTx(...a)
        orden.push('sobre')
        return sobre
      })
      jest.spyOn(cajaDeLaGaveta, 'cajaParaDevolverEnTx').mockImplementation(async (...a) => {
        const caja = await cajaParaDevolverEnTx(...a)
        orden.push('gaveta')
        return caja
      })
      jest.spyOn(turnos, 'claimShiftForRefund').mockImplementation((...a) => {
        orden.push('turno')
        return claimShiftForRefund(...a)
      })
      return { orden, gancho: jest.fn(async () => void orden.push('gancho')) }
    }

    it('a saldo a favor: sobre → gancho → turno', async () => {
      const { customerId } = await clientaConSobre()
      const f = await folio()
      const { orden, gancho } = espiarElOrden()

      await issuePosRefund({
        venueId,
        paymentId: f.cobros[0],
        reason: 'RETURNED_GOODS',
        staffId,
        refundMethod: 'STORE_CREDIT',
        customerId,
        idempotencyKey: `puerta-${randomUUID()}`,
        paquete: { orderItemId: f.paquete!, amountCents: 70000, devolucionesDelFolioVistas: [], bajoCandado: gancho },
      })

      expect(orden).toEqual(['sobre', 'gancho', 'turno'])
    })

    it('una venta de la máquina de efectivo, que sale de la gaveta: gaveta → gancho → turno', async () => {
      const f = await folio()
      await prisma.payment.update({
        where: { id: f.cobros[0] },
        data: { method: 'CASH', source: 'POS', fundsFlow: 'EXTERNAL_RECORDED', merchantAccountId: null, cashMachineRef: 'QP-TOPE-1' },
      })
      const caja = await prisma.cashDrawerSession.create({
        data: { venueId, openedByStaffId: staffId, openedByName: 'Caja', startingAmount: D(2000) },
      })
      const { orden, gancho } = espiarElOrden()
      try {
        await puerta(f, 70000, { gancho })
      } finally {
        await prisma.cashDrawerSession.update({ where: { id: caja.id }, data: { status: 'CLOSED' } })
      }

      expect(orden).toEqual(['gaveta', 'gancho', 'turno'])
      const salidas = await prisma.cashDrawerEvent.findMany({ where: { sessionId: caja.id, type: 'PAY_OUT' }, take: 5 })
      expect(salidas.map(e => cents(e.amount))).toEqual([70000])
    })
  })
})
