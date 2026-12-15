/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 18: lo que el panel sabe del paquete en el folio (diseño §4.1 y §4.2).
 *
 * `estadoDelPaqueteEnElFolio` sólo lee: el estado de cada paquete, lo que sugiere devolver, sus cobros con sus destinos (los mismos que
 * admite el POST), el caso, los avisos y las devoluciones de la cuenta, cada parte según el permiso de quien pregunta. Al final, por la
 * app completa (`app.ts` con sus routers y una sesión de verdad).
 */
import '../../__helpers__/integration-setup'
import type { Server } from 'http'
import cuid from 'cuid'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { Prisma, type StaffRole } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { ensureGiftCardTender } from '@/services/giftCards/giftCardTender'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import { absorberFaltante, estadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

const run = cuid()
const D = (n: number | string) => new Prisma.Decimal(n)
const DIA = 24 * 60 * 60 * 1000
const ILIMITADO = 99_999

const TODOS = ['orders:read', 'payments:read', 'creditPacks:read', 'creditPacks:delete', 'payments:refund']
type Estado = Awaited<ReturnType<typeof estadoDelPaqueteEnElFolio>>

let orgId: string
let venueId: string
let otroVenueId: string
let staffId: string
let clienta: string
let titular: string
let yoga: string
let packId: string
let terminalId: string
let comercioId: string
let server: Server

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  const sucursal = async (s: string) =>
    (
      await prisma.venue.create({
        data: {
          organizationId: orgId,
          name: `${run}-${s}`,
          slug: `${run}-${s}`,
          status: 'ACTIVE',
          timezone: 'America/Mexico_City',
          seatCapExempt: true,
        },
      })
    ).id
  venueId = await sucursal('estado')
  otroVenueId = await sucursal('otro')
  staffId = (
    await prisma.staff.create({
      data: {
        email: `${run}-gerente@example.test`,
        firstName: 'Lupita',
        lastName: 'Prueba',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'MANAGER' } },
      },
    })
  ).id
  clienta = (await prisma.customer.create({ data: { venueId, firstName: 'Clienta', lastName: 'Del folio' } })).id
  titular = (await prisma.customer.create({ data: { venueId, firstName: 'Titularia', lastName: 'Reservada', phone: '+525500112233' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${run}` } })
  yoga = (
    await prisma.product.create({
      data: { venueId, sku: `YO-${run}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: D(200) },
    })
  ).id
  packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga, quantity: 10 }] } },
    })
  ).id
  terminalId = (await prisma.terminal.create({ data: { venueId, serialNumber: `AVQD-${run}`, name: 'Terminal 2', type: 'TPV_ANDROID' } }))
    .id
  comercioId = (
    await prisma.merchantAccount.create({
      data: {
        provider: {
          connectOrCreate: {
            where: { code: 'ANGELPAY' },
            create: { code: 'ANGELPAY', name: 'AngelPay', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
          },
        },
        externalMerchantId: `${run}-tarjeta`,
        alias: 'Tarjeta de prueba',
        credentialsEncrypted: {},
      },
    })
  ).id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(error => console.warn('paqueteEnElFolio.estado: limpieza', String(error)))
  await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.transactionCost.deleteMany({ where: { payment: { venueId } } }))
  await step(() => limpiarNegocioDePrueba(venueId))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.merchantAccount.deleteMany({ where: { id: comercioId } }))
  await prisma.$disconnect()
})

afterEach(() => prisma.venueSettings.deleteMany({ where: { venueId } }))

type DatosDelCobro = Partial<Prisma.PaymentUncheckedCreateInput> & { pesos?: number }
/** Un cobro (o, con `type: 'REFUND'`, una devolución) de la cuenta. Sin más: efectivo de la caja. */
const movimiento = (orderId: string, { pesos = 1000, ...o }: DatosDelCobro = {}) =>
  prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: D(pesos),
      tipAmount: D(0),
      netAmount: D(pesos),
      feeAmount: D(0),
      feePercentage: D(0),
      method: 'CASH',
      source: 'POS',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      type: 'REGULAR',
      ...o,
    },
  })
const TARJETA_TPV = (): DatosDelCobro => ({
  method: 'CREDIT_CARD',
  source: 'TPV',
  fundsFlow: 'AVOQADO_PROCESSED',
  merchantAccountId: comercioId,
  terminalId,
  maskedPan: '411111******4242',
})

interface Opciones {
  /** Lo que cubre el folio: PAID si es todo. Cada cobro, como `movimiento`. */
  cobros?: DatosDelCobro[]
  /** La compra del renglón; `null` = sin compra (retenido si está pagado). */
  compra?: Partial<Prisma.CreditPackPurchaseUncheckedCreateInput> | null
  saldos?: Array<{ total: number; restantes: number; unlimited?: boolean }>
  shake?: boolean
}
/** Un folio con un paquete de $1,000 de 10 clases (renglón sin producto, como la tienda) y, si se pide, un shake de $100. */
async function folio(o: Opciones = {}) {
  const total = o.shake ? 1100 : 1000
  const cobros = o.cobros ?? [{ pesos: total }]
  const pagado = cobros.reduce((s, c) => s + (c.pesos ?? 1000), 0)
  const pagada = pagado >= total
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      originSystem: 'AVOQADO',
      customerId: clienta,
      subtotal: D(total),
      taxAmount: D(0),
      total: D(total),
      paidAmount: D(pagado),
      remainingBalance: D(Math.max(0, total - pagado)),
      createdById: staffId,
      status: pagada ? 'COMPLETED' : 'PENDING',
      paymentStatus: pagada ? 'PAID' : 'PARTIAL',
    },
  })
  const renglon = (data: Partial<Prisma.OrderItemUncheckedCreateInput>, pesos: number) =>
    prisma.orderItem.create({
      data: { orderId: orden.id, productName: 'Shake', quantity: 1, unitPrice: D(pesos), taxAmount: D(0), total: D(pesos), ...data },
    })
  const linea = (await renglon({ productName: '10 clases', creditPackId: packId }, 1000)).id
  await prisma.creditPackLineTitular.create({ data: { orderItemId: linea, venueId, customerId: titular } })
  if (o.shake) await renglon({}, 100)
  const pagos = []
  for (const c of cobros) pagos.push(await movimiento(orden.id, c))
  let compraId: string | null = null
  if (pagada && o.compra !== null) {
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId: titular,
        creditPackId: packId,
        amountPaid: D(1000),
        orderItemId: linea,
        expiresAt: new Date(Date.now() + 30 * DIA),
        ...o.compra,
      },
    })
    compraId = compra.id
    for (const s of o.saldos ?? [{ total: 10, restantes: 10 }]) {
      const saldo = await prisma.creditItemBalance.create({
        data: {
          creditPackPurchaseId: compra.id,
          productId: yoga,
          originalQuantity: s.total,
          remainingQuantity: s.restantes,
          unlimited: s.unlimited ?? false,
        },
      })
      await movimientoDeClases(compra.id, saldo.id, 'PURCHASE', s.total)
    }
  }
  return { orderId: orden.id, linea, pagos, compraId }
}
type Folio = Awaited<ReturnType<typeof folio>>

const movimientoDeClases = (creditPackPurchaseId: string, creditItemBalanceId: string, type: 'PURCHASE' | 'REDEEM', quantity: number) =>
  prisma.creditTransaction.create({
    data: { venueId, customerId: titular, creditPackPurchaseId, creditItemBalanceId, type, quantity },
  })

/** Un asiento de devolución como los de los escritores: por renglón del paquete (con su marca) o por importe. */
const devolucion = (
  f: Folio,
  pesos: number,
  o: { dePaquete?: 'PUERTA' | 'POR_FUERA'; renglon?: boolean; cobro?: number } & DatosDelCobro = {},
) => {
  const { dePaquete, renglon = !!dePaquete, cobro = 0, ...resto } = o
  return movimiento(f.orderId, {
    pesos: -pesos,
    type: 'REFUND',
    processor: 'dashboard',
    processedById: staffId,
    processorData: {
      originalPaymentId: f.pagos[cobro].id,
      ...(renglon ? { refundedItems: [{ orderItemId: f.linea, quantity: 1, amountCents: pesos * 100 }] } : {}),
      ...(dePaquete ? { dePaquete } : {}),
    },
    ...resto,
  })
}

let ref = 0
/** La terminal ya devolvió a la tarjeta y avisa, por su escritor de verdad. */
const terminal = (f: Folio, cents: number) =>
  recordRefund(
    venueId,
    {
      venueId,
      originalPaymentId: f.pagos[0].id,
      originalOrderId: f.orderId,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: comercioId,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: `REF-${run.slice(-8)}-${++ref}`,
      isPartialRefund: true,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: `${run.slice(-10)}-terminal-${ref}`,
    } as Parameters<typeof recordRefund>[1],
    staffId,
  )

/** `retiradas`: las clases de yoga que se retiraron (`null` = ilimitado); sin él, un renglón retenido, que no tenía clases. */
const decision = (origen: 'PUERTA' | 'RETIRAR' | 'POR_FUERA', devolucionesAlRetirar: string[] = [], retiradas?: number | null) => ({
  origen,
  staffId,
  at: new Date().toISOString(),
  importeCents: 0,
  clasesRetiradas: retiradas === undefined ? [] : [{ productId: yoga, cantidad: retiradas }],
  faltanteVistoCents: null,
  devolucionesAlRetirar,
})

const leer = (f: { orderId: string }, permisos: string[] = TODOS): Promise<Estado> =>
  estadoDelPaqueteEnElFolio({ venueId, orderId: f.orderId, puede: p => permisos.includes(p) })
const destinos = (e: Estado, cobro = 0) => e.paquetes[0].cobros[cobro].destinos
const soloSaldo = (storeCreditOnly: boolean) =>
  prisma.venueSettings.upsert({ where: { venueId }, create: { venueId, storeCreditOnly }, update: { storeCreditOnly } })
/** Sin las dos llaves el SERVIDOR no sabe dar saldo a favor. */
async function sinLlaves<T>(fn: () => Promise<T>): Promise<T> {
  const llave = process.env.GIFT_CARD_HMAC_KEY
  delete process.env.GIFT_CARD_HMAC_KEY
  try {
    return await fn()
  } finally {
    process.env.GIFT_CARD_HMAC_KEY = llave
  }
}

describe('hz:433063d4:D18 · el estado del paquete para el panel · Postgres real', () => {
  describe('cada paquete', () => {
    it('3 de 10 clases usadas: sugerido $700', async () => {
      const f = await folio({ saldos: [{ total: 10, restantes: 7 }] })
      const e = await leer(f)
      expect(e.paquetes).toHaveLength(1)
      expect(e.paquetes[0]).toMatchObject({
        orderItemId: f.linea,
        name: '10 clases',
        totalCents: 100000,
        devueltoCents: 0,
        estado: 'ENTREGADO',
        devueltoFueraDespuesDelRetiroCents: 0,
        devolverMas: false,
        sugeridoCents: 70000,
        compra: {
          id: f.compraId,
          status: 'ACTIVE',
          clases: [{ productId: yoga, nombre: 'Yoga', total: 10, restantes: 7 }],
          ilimitado: false,
          vencido: false,
          movimientos: 1,
        },
      })
      expect(e.caso).toBeNull()
    })

    it('el sugerido va a centavos hacia abajo, y sin usar es el total', async () => {
      expect((await leer(await folio({ saldos: [{ total: 3, restantes: 2 }] }))).paquetes[0].sugeridoCents).toBe(66666)
      expect((await leer(await folio())).paquetes[0].sugeridoCents).toBe(100000)
    })

    it('ilimitado ya usado → sugerido null; sin usar, el total; nunca enseña su 99,999', async () => {
      const usado = await leer(await folio({ saldos: [{ total: ILIMITADO, restantes: ILIMITADO - 1, unlimited: true }] }))
      expect(usado.paquetes[0].sugeridoCents).toBeNull()
      expect(usado.paquetes[0].compra).toMatchObject({
        ilimitado: true,
        clases: [{ productId: yoga, nombre: 'Yoga', total: null, restantes: null }],
      })
      const nuevo = await leer(await folio({ saldos: [{ total: ILIMITADO, restantes: ILIMITADO, unlimited: true }] }))
      expect(nuevo.paquetes[0].sugeridoCents).toBe(100000)
    })

    it('vencido → vencido true y sugerido null', async () => {
      const e = await leer(await folio({ compra: { expiresAt: new Date(Date.now() - DIA) } }))
      expect(e.paquetes[0]).toMatchObject({ estado: 'ENTREGADO', sugeridoCents: null, compra: { vencido: true } })
    })

    it('un uso del ilimitado sube movimientos', async () => {
      const f = await folio({ saldos: [{ total: ILIMITADO, restantes: ILIMITADO, unlimited: true }] })
      const antes = (await leer(f)).paquetes[0].compra!.movimientos
      const saldo = await prisma.creditItemBalance.findFirstOrThrow({ where: { creditPackPurchaseId: f.compraId! } })
      await prisma.creditItemBalance.update({ where: { id: saldo.id }, data: { remainingQuantity: { decrement: 1 } } })
      await movimientoDeClases(f.compraId!, saldo.id, 'REDEEM', -1)
      expect((await leer(f)).paquetes[0].compra!.movimientos).toBe(antes + 1)
    })

    it('folio sólo abonado → estado SIN_PAGAR', async () => {
      const e = await leer(await folio({ cobros: [{ pesos: 400 }] }))
      expect(e.paquetes[0]).toMatchObject({ estado: 'SIN_PAGAR', compra: null, sugeridoCents: null })
    })

    it('cuenta anulada que dice PAID y sin compra → SIN_PAGAR: nunca se entrega', async () => {
      const f = await folio({ compra: null })
      await prisma.order.update({ where: { id: f.orderId }, data: { status: 'CANCELLED' } })
      expect(await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).toMatchObject({ paymentStatus: 'PAID' })
      expect((await leer(f)).paquetes[0]).toMatchObject({ estado: 'SIN_PAGAR', compra: null, sugeridoCents: null })
    })

    it('renglón retenido sin compra → estado RETENIDO, con el total de sugerido', async () => {
      const e = await leer(await folio({ compra: null }))
      expect(e.paquetes[0]).toMatchObject({ estado: 'RETENIDO', compra: null, sugeridoCents: 100000 })
    })

    it('devuelto $600 de $1,000 → DEVUELTO con devueltoCents 60000 y «Devolver más»', async () => {
      const f = await folio({
        compra: { status: 'REFUNDED', refundDecision: decision('PUERTA', [], 10) },
        saldos: [{ total: 10, restantes: 0 }],
      })
      const r = await devolucion(f, 600, { dePaquete: 'PUERTA' })
      const e = await leer(f)
      expect(e.paquetes[0]).toMatchObject({
        estado: 'DEVUELTO',
        devueltoCents: 60000,
        devolverMas: true,
        sugeridoCents: 40000,
        devueltoFueraDespuesDelRetiroCents: 0,
      })
      expect(e.paquetes[0].cobros[0].quedanVentaCents).toBe(40000)
      expect(e.devolucionesDelFolio).toEqual([
        { refundPaymentId: r.id, amountCents: 60000, at: r.createdAt.toISOString(), deLaPuerta: true },
      ])
    })

    it('«Devolver más» sugiere lo que falta de lo sugerido al retirar, no todo lo que le queda al renglón', async () => {
      const devuelto = async (pesos: number, o: Parameters<typeof folio>[0], permisos?: string[]) => {
        const f = await folio(o)
        if (pesos) await devolucion(f, pesos, { dePaquete: 'PUERTA' })
        return (await leer(f, permisos)).paquetes[0].sugeridoCents
      }
      const retirado = (cantidad?: number | null, origen: 'PUERTA' | 'RETIRAR' = 'PUERTA', expiresAt?: Date) => ({
        compra: { status: 'REFUNDED' as const, refundDecision: decision(origen, [], cantidad), ...(expiresAt ? { expiresAt } : {}) },
        saldos: [{ total: 10, restantes: 0 }],
      })
      // 3 de 10 usadas: al retirar se sugirieron $700.
      expect(await devuelto(600, retirado(7))).toBe(10000)
      expect(await devuelto(700, retirado(7))).toBe(0)
      expect(await devuelto(900, retirado(7))).toBe(0)
      // Un renglón retenido nunca dio clases: se sugirió el total.
      expect(await devuelto(600, retirado())).toBe(40000)
      // Ilimitado, vencido al retirarse o retirado sin la puerta: nada que sugerir. Sin ver los pagos tampoco: diría cuánto se devolvió.
      expect(await devuelto(600, { ...retirado(null), saldos: [{ total: ILIMITADO, restantes: 0, unlimited: true }] })).toBeNull()
      expect(await devuelto(600, retirado(7, 'PUERTA', new Date(Date.now() - DIA)))).toBeNull()
      expect(await devuelto(0, retirado(7, 'RETIRAR'))).toBeNull()
      expect(
        await devuelto(
          600,
          retirado(7),
          TODOS.filter(p => p !== 'payments:read'),
        ),
      ).toBeNull()
    })

    describe('lo que devolvió la terminal después del retiro también baja lo que falta', () => {
      /** Shake $100 + paquete de $1,000 sin usar, ya retirado con $600 devueltos: faltan $400. */
      const conSeiscientos = async (devolucionesAlRetirar: string[] = []) => {
        const f = await folio({
          shake: true,
          compra: { status: 'REFUNDED', refundDecision: decision('PUERTA', devolucionesAlRetirar, 10) },
          saldos: [{ total: 10, restantes: 0 }],
        })
        await devolucion(f, 600, { dePaquete: 'PUERTA' })
        return f
      }
      const falta = async (f: Folio) => (await leer(f)).paquetes.map(p => p.sugeridoCents)

      it('$150 por importe → faltan $250; con propina, sólo cuenta su venta; nunca menos de $0', async () => {
        const f = await conSeiscientos()
        expect(await falta(f)).toEqual([40000])
        await devolucion(f, 150, { processor: 'angelpay' })
        expect(await falta(f)).toEqual([25000])
        await devolucion(f, 50, { processor: 'angelpay', tipAmount: D(-20) })
        expect(await falta(f)).toEqual([20000])
        // El panel de siempre guarda la lista vacía o sin ella: las dos son por importe.
        await devolucion(f, 100, { processorData: { originalPaymentId: f.pagos[0].id, refundedItems: [] } })
        expect(await falta(f)).toEqual([10000])
        await devolucion(f, 200, { processor: 'angelpay' })
        expect(await falta(f)).toEqual([0])
      })

      it('el shake devuelto por productos no es dinero del paquete: siguen faltando $400', async () => {
        const f = await conSeiscientos()
        const { id } = await prisma.orderItem.findFirstOrThrow({ where: { orderId: f.orderId, creditPackId: null }, select: { id: true } })
        await devolucion(f, 100, {
          processorData: { originalPaymentId: f.pagos[0].id, refundedItems: [{ orderItemId: id, quantity: 1, amountCents: 10000 }] },
        })
        expect(await falta(f)).toEqual([40000])
      })

      it('lo que la terminal devolvió ANTES del retiro no baja nada: quien retiró ya lo vio', async () => {
        const f = await conSeiscientos()
        const antes = await devolucion(f, 100, { processor: 'angelpay' })
        await prisma.creditPackPurchase.update({
          where: { id: f.compraId! },
          data: { refundDecision: decision('PUERTA', [antes.id], 10) },
        })
        expect(await falta(f)).toEqual([40000])
      })

      it('dos paquetes retirados: no se sabe de cuál salió, así que baja en los dos', async () => {
        const f = await conSeiscientos()
        const otro = await prisma.orderItem.create({
          data: {
            orderId: f.orderId,
            productName: 'Otro',
            quantity: 1,
            unitPrice: D(1000),
            taxAmount: D(0),
            total: D(1000),
            creditPackId: packId,
          },
        })
        await prisma.creditPackPurchase.create({
          data: {
            venueId,
            customerId: titular,
            creditPackId: packId,
            amountPaid: D(1000),
            orderItemId: otro.id,
            status: 'REFUNDED',
            refundDecision: decision('PUERTA', [], 5),
            itemBalances: { create: { productId: yoga, originalQuantity: 10, remainingQuantity: 0 } },
          },
        })
        expect((await falta(f)).sort()).toEqual([40000, 50000])
        await devolucion(f, 150, { processor: 'angelpay' })
        expect((await falta(f)).sort()).toEqual([25000, 35000])
      })
    })

    it('vencido DESPUÉS de retirarse: lo sugerido al retirar no cambia', async () => {
      const f = await folio({
        compra: {
          status: 'REFUNDED',
          refundDecision: { ...decision('PUERTA', [], 7), at: new Date(Date.now() - 2 * DIA).toISOString() },
          expiresAt: new Date(Date.now() - DIA),
        },
        saldos: [{ total: 10, restantes: 0 }],
      })
      await devolucion(f, 600, { dePaquete: 'PUERTA' })
      expect((await leer(f)).paquetes[0].sugeridoCents).toBe(10000)
    })

    it('devuelto completo, o sin cobros con saldo → devolverMas false', async () => {
      const entero = await folio({ compra: { status: 'REFUNDED', refundDecision: decision('PUERTA') } })
      await devolucion(entero, 1000, { dePaquete: 'PUERTA' })
      expect((await leer(entero)).paquetes[0]).toMatchObject({ devueltoCents: 100000, devolverMas: false })
      // $600 por la puerta y los otros $400 del cobro por importe en la terminal: ya no hay de dónde devolver.
      const sinSaldo = await folio({ compra: { status: 'REFUNDED', refundDecision: decision('PUERTA') } })
      await devolucion(sinSaldo, 600, { dePaquete: 'PUERTA' })
      await devolucion(sinSaldo, 400, { processor: 'angelpay' })
      expect((await leer(sinSaldo)).paquetes[0]).toMatchObject({ devueltoCents: 60000, devolverMas: false })
    })

    it('retirado con «Retirar el paquete» → devolverMas false aunque le quede', async () => {
      const e = await leer(await folio({ compra: { status: 'REFUNDED', refundDecision: decision('RETIRAR') } }))
      expect(e.paquetes[0]).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 0, devolverMas: false })
      expect(e.paquetes[0].cobros[0].quedanVentaCents).toBe(100000)
    })

    it('devueltoFueraDespuesDelRetiroCents: por ids (aunque su hora sea anterior) y sin las de la puerta', async () => {
      const f = await folio({ shake: true })
      const antes = await devolucion(f, 50, { processor: 'angelpay' })
      await prisma.creditPackPurchase.update({
        where: { id: f.compraId! },
        data: { status: 'REFUNDED', refundDecision: decision('PUERTA', [antes.id]) },
      })
      await devolucion(f, 300, { dePaquete: 'PUERTA' })
      await devolucion(f, 200, { dePaquete: 'POR_FUERA' })
      expect((await leer(f)).paquetes[0].devueltoFueraDespuesDelRetiroCents).toBe(0)
      // Esperó el candado de la cuenta: su hora es anterior al retiro, pero el retiro no la vio.
      await devolucion(f, 40, { processor: 'angelpay', createdAt: new Date(Date.now() - DIA) })
      expect((await leer(f)).paquetes[0].devueltoFueraDespuesDelRetiroCents).toBe(4000)
      // La pura propina no es dinero del paquete.
      await devolucion(f, 0, { processor: 'angelpay', amount: D(0), tipAmount: D(-15) })
      expect((await leer(f)).paquetes[0].devueltoFueraDespuesDelRetiroCents).toBe(4000)
    })
  })

  describe('sus cobros', () => {
    it('cobro con tarjeta de la terminal: porFuera true y sin destino «mismo medio» a tarjeta', async () => {
      const f = await folio({ cobros: [TARJETA_TPV()] })
      const [cobro] = (await leer(f)).paquetes[0].cobros
      expect(cobro).toMatchObject({
        paymentId: f.pagos[0].id,
        metodo: 'CREDIT_CARD',
        etiqueta: 'Tarjeta',
        last4: '4242',
        quedanVentaCents: 100000,
        quedanPropinaCents: 0,
        porFuera: true,
        seDevuelveEnLaTerminal: true,
      })
      expect(cobro.destinos).toEqual([{ destino: 'SALDO_A_FAVOR', permisoRequerido: 'payments:refund' }])
    })

    it('seDevuelveEnLaTerminal sólo dice sí de una tarjeta de NUESTRA terminal: ni de otra terminal con «Sólo saldo a favor» ni en efectivo', async () => {
      await prisma.venueSettings.create({ data: { venueId, storeCreditOnly: true } })
      const leerCon = async (cobro: DatosDelCobro) => (await leer(await folio({ cobros: [cobro] }))).paquetes[0].cobros[0]
      const deOtra = await leerCon({ method: 'CREDIT_CARD', source: 'POS', fundsFlow: 'EXTERNAL_RECORDED' })
      // Sin el dato, el panel lo deducía de aquí: con tarjeta y sin «por el mismo medio».
      expect([deOtra.porFuera, deOtra.destinos.map(d => d.destino)]).toEqual([true, ['SALDO_A_FAVOR']])
      expect(deOtra.seDevuelveEnLaTerminal).toBe(false)
      expect((await leerCon({})).seDevuelveEnLaTerminal).toBe(false)
      expect((await leerCon(TARJETA_TPV())).seDevuelveEnLaTerminal).toBe(true)
    })

    it('tarjeta de otra terminal: porFuera true, y por el mismo medio se registra aquí', async () => {
      const f = await folio({ cobros: [{ method: 'CREDIT_CARD', source: 'POS', fundsFlow: 'EXTERNAL_RECORDED' }] })
      const [cobro] = (await leer(f)).paquetes[0].cobros
      expect(cobro.porFuera).toBe(true)
      expect(cobro.destinos.map(d => d.destino)).toEqual(['MISMO_MEDIO', 'SALDO_A_FAVOR'])
    })

    it('efectivo: destino efectivo, porFuera false', async () => {
      const [cobro] = (await leer(await folio())).paquetes[0].cobros
      expect(cobro).toMatchObject({ metodo: 'CASH', etiqueta: 'Efectivo', last4: null, porFuera: false })
      expect(cobro.destinos).toContainEqual({ destino: 'MISMO_MEDIO', permisoRequerido: 'payments:refund' })
      expect(cobro.destinos.map(d => d.destino)).not.toContain('EFECTIVO_ESCOGIDO')
    })

    it('transferencia: por el mismo medio, o en efectivo con su permiso', async () => {
      const e = await leer(await folio({ cobros: [{ method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' }] }))
      expect(destinos(e)).toEqual([
        { destino: 'MISMO_MEDIO', permisoRequerido: 'payments:refund' },
        { destino: 'EFECTIVO_ESCOGIDO', permisoRequerido: 'payments:refund-to-cash' },
        { destino: 'SALDO_A_FAVOR', permisoRequerido: 'payments:refund' },
      ])
    })

    it('cobro de la máquina de efectivo → destino GAVETA con payments:refund-to-cash', async () => {
      const e = await leer(await folio({ cobros: [{ fundsFlow: 'EXTERNAL_RECORDED', cashMachineRef: `QP-${run.slice(-8)}` }] }))
      expect(destinos(e)).toContainEqual({ destino: 'GAVETA', permisoRequerido: 'payments:refund-to-cash' })
      expect(destinos(e).map(d => d.destino)).not.toContain('MISMO_MEDIO')
    })

    it('con llaves y sin la política → efectivo y saldo a favor', async () => {
      const e = await leer(await folio())
      expect(destinos(e).map(d => d.destino)).toEqual(['MISMO_MEDIO', 'TRANSFERENCIA', 'SALDO_A_FAVOR'])
    })

    it('«Sólo saldo a favor» prendido: un cobro en efectivo ofrece sólo saldo a favor; uno pagado con tarjeta de regalo, volver a ella', async () => {
      const { id: tenderTypeId } = await ensureGiftCardTender(prisma, venueId)
      await soloSaldo(true)
      const e = await leer(
        await folio({
          cobros: [{ pesos: 600 }, { pesos: 400, method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderTypeId, tenderRevision: 1 }],
        }),
      )
      expect(destinos(e, 0)).toEqual([{ destino: 'SALDO_A_FAVOR', permisoRequerido: 'payments:refund' }])
      expect(destinos(e, 1)).toEqual([{ destino: 'MISMO_MEDIO', permisoRequerido: 'payments:refund' }])
    })

    // hz:fa9494ad:D14: hoy ese medio no llega a un folio (lo escribe sólo la llegada de una reserva); si llegara, la puerta no lo toca.
    it('«Pagado en línea» no es dinero de la caja ni tarjeta de la terminal: ningún destino y sin «Ya se devolvió por fuera»', async () => {
      const { id: tenderTypeId } = await ensureReservationPrepaymentTender(prisma, venueId)
      const enLinea = {
        pesos: 400,
        method: 'OTHER',
        source: 'OTHER',
        fundsFlow: 'EXTERNAL_RECORDED',
        tenderTypeId,
        tenderRevision: 1,
      } as const
      const e = await leer(await folio({ cobros: [{ pesos: 600 }, enLinea] }))
      expect(destinos(e, 0).length).toBeGreaterThan(0)
      expect(e.paquetes[0].cobros[1]).toMatchObject({ destinos: [], porFuera: false, seDevuelveEnLaTerminal: false })
    })

    it('guardado pero sin las llaves del saldo a favor → ofrece efectivo y ninguno SALDO_A_FAVOR', async () => {
      await soloSaldo(true)
      const f = await folio()
      const e = await sinLlaves(() => leer(f))
      expect(destinos(e).map(d => d.destino)).toEqual(['MISMO_MEDIO', 'TRANSFERENCIA'])
    })

    it('dos cobros con la misma tarjeta se distinguen por su hora y su total original (venta + propina), que una devolución no cambia', async () => {
      const a = { ...TARJETA_TPV(), pesos: 400, tipAmount: D(20), createdAt: new Date('2026-12-15T16:05:00.000Z') }
      const f = await folio({ cobros: [a, { ...TARJETA_TPV(), pesos: 600, createdAt: new Date('2026-12-15T16:40:00.000Z') }] })
      await devolucion(f, 100)
      expect((await leer(f)).paquetes[0].cobros.map(c => [c.last4, c.at, c.totalCents, c.quedanVentaCents])).toEqual([
        ['4242', '2026-12-15T16:05:00.000Z', 42000, 30000],
        ['4242', '2026-12-15T16:40:00.000Z', 60000, 60000],
      ])
    })

    it('la hora de un cobro es la misma que enseña «Pagos» en esa venta (`createdAt`), también si se hizo sin internet', async () => {
      const llegada = new Date('2026-12-15T18:30:00.000Z')
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), clientCreatedAt: new Date('2026-12-15T16:05:00.000Z'), createdAt: llegada }] })
      expect((await leer(f)).paquetes[0].cobros[0].at).toBe(llegada.toISOString())
    })

    it('lo que le queda a cada cobro va por componente: la propina devuelta no baja la venta', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), tipAmount: D(50) }] })
      await devolucion(f, 0, { tipAmount: D(-20), amount: D(0) })
      const [cobro] = (await leer(f)).paquetes[0].cobros
      expect(cobro).toMatchObject({ quedanVentaCents: 100000, quedanPropinaCents: 3000 })
    })

    it('devolucionesPrevias: la de la puerta dice «Panel» y la de un comprobante «Por fuera»', async () => {
      const f = await folio()
      await devolucion(f, 100, { dePaquete: 'PUERTA' })
      await devolucion(f, 100, { dePaquete: 'POR_FUERA' })
      const [cobro] = (await leer(f)).paquetes[0].cobros
      expect(cobro.devolucionesPrevias.map(d => d.origen)).toEqual(['Panel', 'Por fuera'])
    })

    it('devolucionesPrevias de ese cobro, de cualquier pantalla', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 600 }, { pesos: 500 }], shake: true })
      const tpv = await terminal(f, 3000)
      const pos = await devolucion(f, 20, { createdByDeviceUid: 'pos-caja-1' })
      const panel = await devolucion(f, 10)
      const otro = await devolucion(f, 5, { cobro: 1 })
      const [tarjeta, efectivo] = (await leer(f)).paquetes[0].cobros
      expect(tarjeta.devolucionesPrevias).toEqual([
        { refundPaymentId: tpv.id, amountCents: 3000, quien: 'Lupita Prueba', origen: 'Terminal', at: expect.any(String) },
        { refundPaymentId: pos.id, amountCents: 2000, quien: 'Lupita Prueba', origen: 'POS', at: pos.createdAt.toISOString() },
        { refundPaymentId: panel.id, amountCents: 1000, quien: 'Lupita Prueba', origen: 'Panel o POS', at: panel.createdAt.toISOString() },
      ])
      expect(efectivo.devolucionesPrevias.map(d => d.refundPaymentId)).toEqual([otro.id])
      expect(tarjeta.quedanVentaCents).toBe(54000)
    })

    it('devolucionesDelFolio trae también las de la TPV; deLaPuerta sale de processorData.dePaquete (asientos con y sin la marca)', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      const tpv = await terminal(f, 1000)
      const puerta = await devolucion(f, 100, { dePaquete: 'PUERTA' })
      const porFuera = await devolucion(f, 100, { dePaquete: 'POR_FUERA' })
      // Por renglón del paquete pero sin la marca: no es de la puerta.
      const sinMarca = await devolucion(f, 100, { renglon: true })
      const e = await leer(f)
      expect(Object.fromEntries(e.devolucionesDelFolio.map(d => [d.refundPaymentId, d.deLaPuerta]))).toEqual({
        [tpv.id]: false,
        [puerta.id]: true,
        [porFuera.id]: true,
        [sinMarca.id]: false,
      })
    })
  })

  describe('lo que se puede devolver sin «Devolver paquete»', () => {
    const tope = async (f: { orderId: string }, permisos?: string[]) => (await leer(f, permisos)).topeSinPaqueteCents

    it('shake $100 + paquete $1,000: $100; con la regla rota, $0; con un abono, todo; sin payments:read, no sale', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      expect(await tope(f)).toBe(10000)
      const sinPagos = await leer(
        f,
        TODOS.filter(p => p !== 'payments:read'),
      )
      expect(sinPagos).not.toHaveProperty('topeSinPaqueteCents')
      await terminal(f, 20000)
      expect(await tope(f)).toBe(0)
      expect(await tope(await folio({ cobros: [{ pesos: 400 }] }))).toBe(40000)
    })
  })

  describe('lo que absorbió el negocio', () => {
    /** «El negocio absorbe» por su escritor real, con el faltante de ahora. */
    const absorbe = async (f: Folio, quien: string) =>
      absorberFaltante({
        venueId,
        orderId: f.orderId,
        staffId: quien,
        puede: () => true,
        idempotencyKey: cuid(),
        faltanteVistoCents: (await leer(f)).caso!.faltanteCents,
      })
    const persona = async (firstName: string) =>
      (
        await prisma.staff.create({
          data: { email: `${cuid()}@example.test`, firstName, lastName: 'Ruiz', venues: { create: { venueId, role: 'MANAGER' } } },
        })
      ).id

    it('cuánto, quién y cuándo; null si nunca, o si al retirar dejó de contar; sin payments:read, no sale', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      expect((await leer(f)).absorcion).toBeNull()
      await terminal(f, 60000)
      await absorbe(f, staffId)
      const fila = await prisma.folioPackAbsorption.findUniqueOrThrow({ where: { orderId: f.orderId } })
      expect((await leer(f)).absorcion).toEqual({ cents: 50000, quien: 'Lupita Prueba', at: fila.updatedAt.toISOString() })
      expect(
        await leer(
          f,
          TODOS.filter(p => p !== 'payments:read'),
        ),
      ).not.toHaveProperty('absorcion')
      await prisma.folioPackAbsorption.update({ where: { id: fila.id }, data: { absorbedCents: 0 } })
      expect((await leer(f)).absorcion).toBeNull()
    })

    it('si absorbieron varias personas, las nombra a todas, una vez y en orden; las de antes de un retiro ya no cuentan', async () => {
      const [ana, beto] = [await persona('Ana'), await persona('Beto')]
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      for (const [centavos, quien] of [
        [60000, ana],
        [10000, beto],
        [10000, ana],
      ] as const) {
        await terminal(f, centavos)
        await absorbe(f, quien)
      }
      expect((await leer(f)).absorcion).toMatchObject({ cents: 70000, quien: 'Ana Ruiz y Beto Ruiz' })
      // Un retiro pone lo absorbido en cero (`retirarPaqueteEnTx`); lo que se absorba después es de quien lo absorbió después.
      await prisma.folioPackAbsorption.update({ where: { orderId: f.orderId }, data: { absorbedCents: 0 } })
      await absorbe(f, beto)
      expect((await leer(f)).absorcion).toMatchObject({ cents: 70000, quien: 'Beto Ruiz' })
    })

    it('la bitácora sólo se lee si hay algo absorbido, y una vez', async () => {
      const lecturas = async (f: Folio) => {
        let veces = 0
        const abrir = prisma.$transaction.bind(prisma)
        const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: any, o: any) =>
          abrir(async (tx: any) => {
            const bitacora = jest.spyOn(tx.activityLog, 'findMany')
            const r = await fn(tx)
            veces += bitacora.mock.calls.length
            return r
          }, o)) as never)
        try {
          await leer(f)
        } finally {
          espia.mockRestore()
        }
        return veces
      }
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      expect(await lecturas(f)).toBe(0)
      await terminal(f, 60000)
      await absorbe(f, staffId)
      expect(await lecturas(f)).toBe(1)
    })
  })

  describe('el caso y el aviso', () => {
    it('la terminal devuelve $1,000 de shake+paquete: el caso con sus números y su evidencia', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      const r = await terminal(f, 100000)
      const e = await leer(f)
      expect(e.caso).toEqual({
        faltanteCents: 90000,
        conservadoVentaCents: 10000,
        pideCents: 100000,
        evidencia: [
          { refundPaymentId: r.id, amountCents: 100000, at: expect.any(String), terminal: 'Terminal 2', last4: '4242', origen: 'TERMINAL' },
        ],
      })
      expect(e.avisos).toEqual([])
      // Sin payments:read el caso (dinero del folio) no se enseña.
      const sinCobros = await leer(
        f,
        TODOS.filter(p => p !== 'payments:read'),
      )
      expect(sinCobros).toMatchObject({ caso: null, avisos: [], devolucionesDelFolio: [] })
    })

    it('la evidencia dice cuánto de la venta se devolvió, sin la propina de esa devolución', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), tipAmount: D(50) }] })
      const r = await devolucion(f, 1000, { processor: 'angelpay', tipAmount: D(-50) })
      const e = await leer(f)
      expect(e.caso!.evidencia.map(d => [d.refundPaymentId, d.amountCents])).toEqual([[r.id, 100000]])
      // La lista de devoluciones del folio sí trae el total, como siempre.
      expect(e.devolucionesDelFolio[0].amountCents).toBe(105000)
    })

    it('la terminal devuelve $100: sin caso, con su aviso; ya quitado, no sale', async () => {
      const f = await folio({ cobros: [{ ...TARJETA_TPV(), pesos: 1100 }], shake: true })
      await terminal(f, 10000)
      const e = await leer(f)
      expect(e.caso).toBeNull()
      expect(e.avisos).toEqual([{ id: expect.any(String), amountCents: 10000, at: expect.any(String) }])
      await prisma.folioPackNotice.update({ where: { id: e.avisos[0].id }, data: { dismissedAt: new Date(), dismissedByStaffId: staffId } })
      expect((await leer(f)).avisos).toEqual([])
    })
  })

  describe('cada parte según su permiso', () => {
    const puede = async (permisos: string[]) => (await leer(await folio(), permisos)).puede

    it('con creditPacks:delete pero sin payments:refund → puede.devolver false y puede.retirar/absorber true', async () => {
      expect(await puede(['orders:read', 'payments:read', 'creditPacks:delete'])).toEqual({
        devolver: false,
        retirar: true,
        absorber: true,
        quitarAviso: false,
      })
    })

    it('con payments:refund sin creditPacks:delete → puede.quitarAviso true y lo demás false', async () => {
      expect(await puede(['orders:read', 'payments:read', 'payments:refund'])).toEqual({
        devolver: false,
        retirar: false,
        absorber: false,
        quitarAviso: true,
      })
    })

    it('con creditPacks:delete y orders:read sin payments:read → puede.absorber false y puede.retirar true', async () => {
      expect(await puede(['orders:read', 'creditPacks:delete'])).toMatchObject({ absorber: false, retirar: true })
    })

    it('con orders:read sin creditPacks:read → compra null; con creditPacks:delete sin payments:read → cobros vacío y puede.retirar true', async () => {
      const f = await folio({ saldos: [{ total: 10, restantes: 7 }] })
      const sinPaquetes = await leer(f, ['orders:read', 'payments:read'])
      expect(sinPaquetes.paquetes[0]).toMatchObject({ estado: 'ENTREGADO', compra: null, sugeridoCents: null })
      expect(sinPaquetes.paquetes[0].cobros).toHaveLength(1)
      const sinCobros = await leer(f, ['orders:read', 'creditPacks:read', 'creditPacks:delete'])
      expect(sinCobros.paquetes[0]).toMatchObject({ cobros: [], sugeridoCents: 70000 })
      expect(sinCobros.puede.retirar).toBe(true)
    })

    it('quien puede retirar ve las clases aunque le falte creditPacks:read: sin ellas no podría confirmar lo que vio', async () => {
      const f = await folio({ saldos: [{ total: 10, restantes: 7 }] })
      const e = await leer(f, ['orders:read', 'creditPacks:delete'])
      expect(e.paquetes[0]).toMatchObject({ compra: { clases: [{ total: 10, restantes: 7 }], movimientos: expect.any(Number) } })
      expect(e.paquetes[0].sugeridoCents).toBe(70000)
    })

    it('sin payments:read no sale ningún importe de cobros ni de devoluciones', async () => {
      const f = await folio({ shake: true, compra: { status: 'REFUNDED', refundDecision: decision('PUERTA') } })
      await devolucion(f, 600, { dePaquete: 'PUERTA' })
      await devolucion(f, 40, { processor: 'angelpay' })
      await prisma.folioPackNotice.create({ data: { venueId, orderId: f.orderId, refundPaymentId: cuid(), amountCents: 4000 } })
      const importes = (e: Estado) => ({
        devuelto: e.paquetes[0].devueltoCents,
        despuesDelRetiro: e.paquetes[0].devueltoFueraDespuesDelRetiroCents,
        cobros: e.paquetes[0].cobros.length,
        caso: e.caso,
        avisos: e.avisos.length,
        devoluciones: e.devolucionesDelFolio.length,
      })
      expect(importes(await leer(f))).toEqual({
        devuelto: 60000,
        despuesDelRetiro: 4000,
        cobros: 1,
        caso: null,
        avisos: 1,
        devoluciones: 2,
      })
      const sinCobros = await leer(
        f,
        TODOS.filter(p => p !== 'payments:read'),
      )
      expect(importes(sinCobros)).toEqual({ devuelto: 0, despuesDelRetiro: 0, cobros: 0, caso: null, avisos: 0, devoluciones: 0 })
      expect(sinCobros.paquetes[0]).toMatchObject({ estado: 'DEVUELTO', devolverMas: true })
    })
  })

  it('otro negocio → 404', async () => {
    const f = await folio()
    await expect(estadoDelPaqueteEnElFolio({ venueId: otroVenueId, orderId: f.orderId, puede: () => true })).rejects.toMatchObject({
      statusCode: 404,
    })
  })

  it('una cuenta sin paquete sale vacía', async () => {
    const f = await folio({ shake: true })
    await prisma.orderItem.update({ where: { id: f.linea }, data: { creditPackId: null } })
    expect(await leer(f)).toEqual({ puede: expect.any(Object), caso: null, avisos: [], devolucionesDelFolio: [], paquetes: [] })
  })
})

describe('hz:433063d4:D18 · por la app real (app.ts con sus routers) y con sesión', () => {
  /** Una persona del negocio: el MANAGER de fábrica, o un puesto con su lista EXACTA de permisos (sin dependencias que se sumen). */
  const persona = async (role: StaffRole = 'MANAGER', exactPermissions?: string[]) => {
    if (exactPermissions)
      await prisma.venueRolePermission.create({
        data: { venueId, role, permissions: [], exactPermissions, exactSince: new Date(), modifiedBy: staffId },
      })
    const { id } = await prisma.staff.create({
      data: {
        email: `${cuid()}@example.test`,
        firstName: 'Con',
        lastName: 'Sesión',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role } },
      },
    })
    return jwt.sign({ sub: id, orgId, venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
  }
  const ruta = (f: Folio, v = venueId) => `/api/v1/dashboard/venues/${v}/orders/${f.orderId}/credit-packs`
  const get = (url: string, token: string) => request(server).get(url).set('Authorization', `Bearer ${token}`)

  it('GET /api/v1/dashboard/venues/:venueId/orders/:orderId/credit-packs por la app real con sesión → 200 y el contrato', async () => {
    const f = await folio({
      cobros: [{ ...TARJETA_TPV(), pesos: 1100 }],
      shake: true,
      compra: { status: 'REFUNDED', refundDecision: decision('PUERTA') },
      saldos: [{ total: 10, restantes: 0 }],
    })
    const r = await devolucion(f, 600, { dePaquete: 'PUERTA' })
    const res = await get(ruta(f), await persona())
    expect([res.status, res.body.message]).toEqual([200, undefined])
    const previa = { refundPaymentId: r.id, amountCents: 60000, at: r.createdAt.toISOString() }
    // Sin envoltura y exacto: ni un campo de más (la titular o la decisión guardada saldrían aquí).
    expect(res.body).toEqual({
      puede: { devolver: true, retirar: true, absorber: true, quitarAviso: true },
      caso: null,
      avisos: [],
      devolucionesDelFolio: [{ ...previa, deLaPuerta: true }],
      topeSinPaqueteCents: 50000,
      absorcion: null,
      paquetes: [
        {
          orderItemId: f.linea,
          name: '10 clases',
          totalCents: 100000,
          devueltoCents: 60000,
          estado: 'DEVUELTO',
          devueltoFueraDespuesDelRetiroCents: 0,
          devolverMas: true,
          compra: {
            id: f.compraId,
            status: 'REFUNDED',
            clases: [{ productId: yoga, nombre: 'Yoga', total: 10, restantes: 0 }],
            ilimitado: false,
            vencido: false,
            movimientos: 1,
          },
          sugeridoCents: 40000,
          cobros: [
            {
              paymentId: f.pagos[0].id,
              metodo: 'CREDIT_CARD',
              etiqueta: 'Tarjeta',
              last4: '4242',
              quedanVentaCents: 50000,
              quedanPropinaCents: 0,
              at: f.pagos[0].createdAt.toISOString(),
              totalCents: 110000,
              destinos: [{ destino: 'SALDO_A_FAVOR', permisoRequerido: 'payments:refund' }],
              porFuera: true,
              seDevuelveEnLaTerminal: true,
              devolucionesPrevias: [{ ...previa, quien: 'Lupita Prueba', origen: 'Panel' }],
            },
          ],
        },
      ],
    })
    for (const secreto of [titular, 'Titularia', 'refundDecision', 'clasesRetiradas', staffId]) expect(res.text).not.toContain(secreto)
  })

  it('los permisos de la sesión mandan: sin orders:read 403, y cada parte según su lista', async () => {
    const f = await folio()
    expect((await get(ruta(f), await persona('KITCHEN', ['creditPacks:read', 'payments:read']))).status).toBe(403)
    const res = await get(ruta(f), await persona('HOST', ['orders:read', 'creditPacks:delete']))
    expect(res.status).toBe(200)
    expect(res.body.puede).toEqual({ devolver: false, retirar: true, absorber: false, quitarAviso: false })
    expect(res.body.paquetes[0]).toMatchObject({ estado: 'ENTREGADO', cobros: [] })
  })

  it('sin sesión → 401; la cuenta de otro negocio → 404', async () => {
    const f = await folio()
    expect((await request(server).get(ruta(f))).status).toBe(401)
    const dueno = await prisma.staff.create({
      data: {
        email: `${cuid()}@example.test`,
        firstName: 'Dueño',
        lastName: 'De dos',
        organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
        venues: { create: { venueId: otroVenueId, role: 'OWNER' } },
      },
    })
    const token = jwt.sign({ sub: dueno.id, orgId, venueId: otroVenueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
      expiresIn: '15m',
    })
    const res = await get(ruta(f, otroVenueId), token)
    expect([res.status, res.body.message]).toEqual([404, 'Cuenta no encontrada'])
  })

  it('el detalle del cobro, el de «Órdenes» y el de la TPV, con orders:read o payments:read y sin creditPacks:read, no traen a la titular (vive en CreditPackLineTitular) y sí creditPackId', async () => {
    const f = await folio()
    const token = await persona('WAITER', ['orders:read', 'payments:read'])
    for (const url of [
      `/api/v1/dashboard/venues/${venueId}/payments/${f.pagos[0].id}`,
      `/api/v1/dashboard/venues/${venueId}/orders/${f.orderId}`,
      `/api/v1/tpv/venues/${venueId}/orders/${f.orderId}`,
    ]) {
      const res = await get(url, token)
      expect([url, res.status]).toEqual([url, 200])
      expect(res.text).toContain(`"creditPackId":"${packId}"`)
      expect(res.text).not.toContain(titular)
      expect(res.text).not.toContain('Titularia')
    }
  })

  it('GET /health trae commit', async () => {
    const antes = process.env.RENDER_GIT_COMMIT
    try {
      process.env.RENDER_GIT_COMMIT = '0123456789abcdef0123456789abcdef01234567'
      expect((await request(server).get('/health')).body).toMatchObject({ status: 'ok', commit: '0123456789ab' })
      delete process.env.RENDER_GIT_COMMIT
      expect((await request(server).get('/health')).body).toMatchObject({ status: 'ok', commit: null })
    } finally {
      if (antes === undefined) delete process.env.RENDER_GIT_COMMIT
      else process.env.RENDER_GIT_COMMIT = antes
    }
  })
})
