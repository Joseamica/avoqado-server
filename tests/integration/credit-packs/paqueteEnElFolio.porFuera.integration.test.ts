/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 20: «Ya se devolvió por fuera» (diseño §4.1), por la app real (`app.ts` con
 * sus routers) y con sesión. Cada prueba abre la hoja (el GET) y manda lo que esa hoja vio, como el DASHBOARD. Es dinero que YA salió: un
 * rechazo no escribe nada (`sinTocar`) y el mismo comprobante o la misma llave nunca se anotan dos veces. En «a la vez» el reintento por
 * bloqueo mutuo baja a un intento: si dos operaciones se trabaran, la prueba lo vería en vez de taparlo.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import cuid from 'cuid'
import { formatInTimeZone } from 'date-fns-tz'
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
import { PaymentEffectsJob } from '@/jobs/payment-effects.job'
import { textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { llaveDelCasoDelPaquete, recalcularCasoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { retirarPaqueteEnTx, type DecisionDelPaquete, type EstadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { PERMISOS_DEL_FOLIO } from '@/services/creditPacks/puertaDelPaquete'
import rutasDelFolio from '@/routes/dashboard/creditPackFolio.routes'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import { enqueuePaymentCommissionInTx, type PaymentEffectClaim } from '@/services/tpv/paymentEffects.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import prisma from '@/utils/prismaClient'
import { asentar, enFila, laCuenta, sinReintentoPorInterbloqueo } from './enFila'
import { ILIMITADO, sembrarTienda, type DatosDelCobro, type Folio, type Tienda } from './sembrarFolioConPaquete'

jest.setTimeout(180_000)

const D = (n: number | string) => new Prisma.Decimal(n)
const cents = (d: Prisma.Decimal | null) => (d ? d.mul(100).toNumber() : null)

let t: Tienda
let server: Server

beforeAll(async () => {
  t = await sembrarTienda('d18-por-fuera')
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

// ── La hoja del DASHBOARD ───────────────────────────────────────────────────────────────────────────────────────────────────────

const ruta = (f: Folio) => `/api/v1/dashboard/venues/${t.venueId}/orders/${f.orderId}/credit-packs`
async function hoja(f: Folio): Promise<EstadoDelPaqueteEnElFolio> {
  const res = await request(server).get(ruta(f)).set('Authorization', `Bearer ${t.gerente.token}`)
  expect([res.status, res.body.message]).toEqual([200, undefined])
  return res.body
}
const loQueVio = (vista: EstadoDelPaqueteEnElFolio, orderItemId: string) => {
  const { compra } = vista.paquetes.find(p => p.orderItemId === orderItemId)!
  return {
    clasesVistas: (compra?.clases ?? []).map(c => ({ productId: c.productId, restantes: c.restantes })),
    movimientosVistos: compra?.movimientos ?? 0,
  }
}
const vistas = (vista: EstadoDelPaqueteEnElFolio) => vista.devolucionesDelFolio.map(d => d.refundPaymentId)

interface Comprobante {
  /** Centavos por renglón, en el orden en que se mandan. Un número = el primer paquete del folio. */
  paquetes?: number | Array<[string, number]>
  loDemas?: number
  propina?: number
  cobro?: number
  numero?: string | null
  descripcion?: string | null
  llave?: string
  token?: string
  vista?: EstadoDelPaqueteEnElFolio
}
/** Un puesto a la medida con los permisos de las tres acciones (la lista exacta se siembra una vez por puesto). */
let deDosPermisos: ReturnType<Tienda['persona']> | null = null
const cajeraDeDosPermisos = () =>
  (deDosPermisos ??= t.persona('HOST', ['orders:read', 'payments:read', 'payments:refund', 'creditPacks:delete']))

let folioDelComprobante = 0
/** «Ya se devolvió por fuera»: el POST real con lo que vio la hoja (si no se da, se abre ahora). */
async function capturar(f: Folio, o: Comprobante) {
  const vista = o.vista ?? (await hoja(f))
  const paquetes: Array<[string, number]> = Array.isArray(o.paquetes) ? o.paquetes : o.paquetes ? [[f.linea, o.paquetes]] : []
  return request(server)
    .post(`${ruta(f)}/external-refund`)
    .set('Authorization', `Bearer ${o.token ?? t.gerente.token}`)
    .send({
      idempotencyKey: o.llave ?? randomUUID(),
      paymentId: f.pagos[o.cobro ?? 0].id,
      devolucionesDelFolioVistas: vistas(vista),
      receiptNumber: o.numero === undefined ? `B-${++folioDelComprobante}` : o.numero,
      description: o.descripcion ?? null,
      paquetes: paquetes.map(([orderItemId, amountCents]) => ({ orderItemId, amountCents, ...loQueVio(vista, orderItemId) })),
      loDemasCents: o.loDemas ?? 0,
      propinaCents: o.propina ?? 0,
    })
}
/** «Devolver paquete» o «Devolver más», por su POST real. */
async function puerta(f: Folio, o: { centavos: number; cobro?: number; vista?: EstadoDelPaqueteEnElFolio; token?: string }) {
  const vista = o.vista ?? (await hoja(f))
  return request(server)
    .post(`${ruta(f)}/${f.linea}/refund`)
    .set('Authorization', `Bearer ${o.token ?? t.gerente.token}`)
    .send({
      idempotencyKey: randomUUID(),
      paymentId: f.pagos[o.cobro ?? 0].id,
      amountCents: o.centavos,
      destino: 'MISMO_MEDIO',
      ...loQueVio(vista, f.linea),
      devolucionesDelFolioVistas: vistas(vista),
    })
}
const bien = (res: { status: number; body: any }) => {
  expect([res.status, res.body.code, res.body.message]).toEqual([201, undefined, undefined])
  return res.body as { captureId: string; refundPaymentIds: string[] }
}
const rechazo = (res: { status: number; body: object }, status: number, code: string | undefined, resto: object = {}) =>
  expect({ status: res.status, ...res.body }).toMatchObject({ status, ...(code ? { code } : {}), ...resto })

// ── Lo que quedó en la base ─────────────────────────────────────────────────────────────────────────────────────────────────────

const devoluciones = (f: Folio) =>
  prisma.payment.findMany({
    where: { venueId: t.venueId, orderId: f.orderId, type: 'REFUND' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 20,
  })
const importes = async (f: Folio) => (await devoluciones(f)).map(d => [cents(d.amount), cents(d.tipAmount)])
const capturas = (f: Folio) =>
  prisma.externalRefundCapture.findMany({ where: { orderId: f.orderId }, orderBy: { createdAt: 'asc' }, take: 20 })
const compraDe = (linea: string) => prisma.creditPackPurchase.findUnique({ where: { orderItemId: linea }, include: { itemBalances: true } })
const decisionDe = async (linea: string) => (await compraDe(linea))!.refundDecision as unknown as DecisionDelPaquete
const casoDe = (f: Folio) => prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llaveDelCasoDelPaquete(f.orderId) } })
/** Unidades y centavos devueltos de un renglón, sumando todos los asientos. */
const devueltoDe = async (f: Folio, linea = f.linea) => {
  const suyos = (await devoluciones(f)).flatMap(d =>
    ((d.processorData as any).refundedItems ?? []).filter((i: any) => i.orderItemId === linea),
  )
  return suyos.reduce((s, i) => ({ unidades: s.unidades + i.quantity, centavos: s.centavos + i.amountCents }), { unidades: 0, centavos: 0 })
}

/** Todo lo que un rechazo no puede mover: asientos, acumulados, capturas, llaves, efectos, bitácora, clases, casos y absorción. */
async function todo(f: Folio) {
  const { venueId, orgId } = t
  return {
    asientos: (await devoluciones(f)).map(r => r.id),
    cobros: (await prisma.payment.findMany({ where: { orderId: f.orderId, type: 'REGULAR' }, orderBy: { id: 'asc' }, take: 10 })).map(
      p => p.processorData,
    ),
    capturas: await prisma.externalRefundCapture.count({ where: { venueId } }),
    llaves: await prisma.idempotencyRequest.count({ where: { organizationId: orgId } }),
    efectos: await prisma.paymentEffect.count({ where: { venueId } }),
    bitacora: await prisma.activityLog.count({
      where: { venueId, action: { in: ['REFUND_CREATED', 'CREDIT_PACK_PURCHASE_REFUNDED', 'ORDER_BALANCE_REOPENED_BY_REFUND'] } },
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
    casos: await prisma.moneyAnomaly.findMany({
      where: { venueId },
      orderBy: { id: 'asc' },
      select: { id: true, resolvedAt: true, amount: true },
      take: 500,
    }),
    absorbido: (await prisma.folioPackAbsorption.findUnique({ where: { orderId: f.orderId } }))?.absorbedCents ?? null,
  }
}
async function sinTocar<T>(f: Folio, fn: () => Promise<T>): Promise<T> {
  const antes = await todo(f)
  const r = await fn()
  expect(await todo(f)).toEqual(antes)
  return r
}

// ── Los demás, por sus caminos de siempre ───────────────────────────────────────────────────────────────────────────────────────

/** Un cobro con tarjeta en la terminal de Avoqado. */
const tarjeta = (pesos: number, o: DatosDelCobro = {}): DatosDelCobro => ({ ...t.TARJETA_TPV, pesos, ...o })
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
/** «Retirar el paquete» (Task 21): la única que retira, con el caso recalculado en la misma transacción. */
const retirar = async (f: Folio, orderItemId: string) => {
  const vio = loQueVio(await hoja(f), orderItemId)
  const cuenta = { venueId: t.venueId, orderId: f.orderId }
  await prisma.$transaction(async tx => {
    await retirarPaqueteEnTx(tx, {
      ...cuenta,
      ...vio,
      orderItemId,
      origen: 'RETIRAR',
      staffId: t.staffId,
      importeCents: 0,
      faltanteVistoCents: null,
    })
    await recalcularCasoDelPaqueteEnTx(tx, { ...cuenta, motivo: 'Retirar el paquete' })
  })
}
/** El trabajador de producción corre este efecto. */
async function correrEfecto(id: string) {
  const fila = await prisma.paymentEffect.update({
    where: { id },
    data: { status: 'PROCESSING', claimToken: cuid(), leaseUntil: new Date(Date.now() + 120_000), attempts: { increment: 1 } },
  })
  const job = new PaymentEffectsJob({
    cron: { start: jest.fn(), stop: jest.fn() },
    claim: async () => [fila as unknown as PaymentEffectClaim],
  })
  expect(await job.runNow()).toEqual({ applied: 1, failed: 0, skipped: 0 })
}

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('hz:433063d4:D18 · «Ya se devolvió por fuera» · por la app real y con sesión', () => {
  it('paquete $1,000 + lo demás $50 + propina $20 → dos asientos, uno por renglones y otro por importe, en una transacción que retira las clases', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100, { tipAmount: D(40) })], saldos: [{ total: 10, restantes: 7 }] })
    const { captureId, refundPaymentIds } = bien(await capturar(f, { paquetes: 100000, loDemas: 5000, propina: 2000, numero: 'bn-00 17' }))

    const [porRenglones, porImporte, ...otros] = await devoluciones(f)
    expect(otros).toEqual([])
    expect([porRenglones.id, porImporte.id]).toEqual(refundPaymentIds)
    expect(await importes(f)).toEqual([
      [-100000, 0],
      [-5000, -2000],
    ])
    // El mismo medio del cobro, sin mover dinero: ni salida de caja ni saldo.
    for (const r of [porRenglones, porImporte])
      expect(r).toMatchObject({
        method: 'CREDIT_CARD',
        fundsFlow: 'AVOQADO_PROCESSED',
        merchantAccountId: t.comercioId,
        processedById: t.staffId,
        processorData: { dePaquete: 'POR_FUERA', originalPaymentId: f.pagos[0].id, note: 'Ya se devolvió por fuera · comprobante BN0017' },
      })
    expect(await prisma.cashDrawerEvent.count({ where: { venueId: t.venueId } })).toBe(0)
    expect((porRenglones.processorData as any).refundedItems).toEqual([
      expect.objectContaining({ orderItemId: f.linea, quantity: 1, amountCents: 100000, productName: '10 clases' }),
    ])
    expect((porImporte.processorData as any).refundedItems).toBeUndefined()

    expect(await capturas(f)).toEqual([
      expect.objectContaining({
        id: captureId,
        originalPaymentId: f.pagos[0].id,
        receiptNumber: 'BN0017',
        description: null,
        staffId: t.staffId,
        refundPaymentIds,
      }),
    ])
    const compra = (await compraDe(f.linea))!
    expect(compra).toMatchObject({ status: 'REFUNDED', itemBalances: [{ remainingQuantity: 0 }] })
    expect(await decisionDe(f.linea)).toMatchObject({
      origen: 'POR_FUERA',
      staffId: t.staffId,
      importeCents: 100000,
      clasesRetiradas: [{ productId: t.yoga, cantidad: 7 }],
      devolucionesAlRetirar: [],
    })
    // Los dos en la bitácora del dueño, en pesos.
    const bitacora = await prisma.activityLog.findMany({ where: { action: 'REFUND_CREATED', entityId: { in: refundPaymentIds } }, take: 5 })
    expect(bitacora.map(b => (b.data as any).amount).sort()).toEqual([1000, 70])
    expect(bitacora[0]).toMatchObject({ staffId: t.staffId, entity: 'Payment', data: { source: 'EXTERNAL_REFUND' } })
    expect(await casoDe(f)).toBeNull()
  })

  it('con dos asientos, el acumulado del cobro y su historial traen los dos, y la captura guarda los dos ids', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const { refundPaymentIds } = bien(await capturar(f, { paquetes: 90000, loDemas: 10000 }))
    const { processorData } = await prisma.payment.findUniqueOrThrow({ where: { id: f.pagos[0].id } })
    expect(processorData).toMatchObject({
      refundedAmount: 1000,
      refundedAmountCents: 100000,
      refunds: [
        { refundPaymentId: refundPaymentIds[0], amountCents: 90000 },
        { refundPaymentId: refundPaymentIds[1], amountCents: 10000 },
      ],
    })
    expect((processorData as any).refunds).toHaveLength(2)
    expect((await capturas(f))[0].refundPaymentIds).toEqual(refundPaymentIds)
    expect((await hoja(f)).paquetes[0].cobros[0]).toMatchObject({ quedanVentaCents: 10000, quedanPropinaCents: 0 })
  })

  it('sólo «Lo demás»: un asiento por importe y el paquete conserva sus clases', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const { refundPaymentIds } = bien(await capturar(f, { loDemas: 10000 }))
    expect(refundPaymentIds).toHaveLength(1)
    expect((await compraDe(f.linea))!.status).toBe('ACTIVE')
  })

  it('la cuenta volvió a deber después de entregar el paquete: «Lo demás» se vuelve a deber y la bitácora lo dice; con la cuenta pagada, no', async () => {
    const reabiertos = (f: Folio) =>
      prisma.activityLog.findMany({
        where: { venueId: t.venueId, action: 'ORDER_BALANCE_REOPENED_BY_REFUND', entityId: f.orderId },
        take: 5,
      })
    const pagada = await t.folio({ shake: true, cobros: [tarjeta(1100, { tipAmount: D(40) })] })
    bien(await capturar(pagada, { loDemas: 5000, propina: 2000 }))
    expect(await reabiertos(pagada)).toEqual([])

    // A la cuenta ya entregada se le agregó algo de $100: dice PARTIAL y debe $100.
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100, { tipAmount: D(40) })] })
    await prisma.orderItem.create({
      data: { orderId: f.orderId, productName: 'Otro shake', quantity: 1, unitPrice: D(100), taxAmount: D(0), total: D(100) },
    })
    await prisma.order.update({
      where: { id: f.orderId },
      data: { subtotal: D(1200), total: D(1200), remainingBalance: D(100), paymentStatus: 'PARTIAL', status: 'CONFIRMED' },
    })
    const { refundPaymentIds } = bien(await capturar(f, { loDemas: 5000, propina: 2000 }))
    expect(await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).toMatchObject({ remainingBalance: D(150) })
    expect(await reabiertos(f)).toEqual([
      expect.objectContaining({
        staffId: t.staffId,
        entity: 'Order',
        data: { refundPaymentId: refundPaymentIds[0], reopenedAmount: 50, reopenedTipAmount: 20, source: 'EXTERNAL_REFUND' },
      }),
    ])
  })

  it('con los escritores reales (puerta, captura, TPV), un segundo «Devolver más» incluido: deLaPuerta true sólo en los de la puerta y la captura', async () => {
    const f = await t.folio({ shake: true, cobros: [{ pesos: 400 }, tarjeta(700)] })
    const ids = {
      puerta: (await puerta(f, { centavos: 30000 })).body.refundPaymentId,
      mas: (await puerta(f, { centavos: 10000 })).body.refundPaymentId,
      captura: bien(await capturar(f, { paquetes: 50000, loDemas: 5000, cobro: 1 })).refundPaymentIds,
      tpv: (await terminal(f, 5000, 1)).id,
    }
    const estado = await hoja(f)
    expect(estado.devolucionesDelFolio.map(d => [d.refundPaymentId, d.deLaPuerta])).toEqual([
      [ids.puerta, true],
      [ids.mas, true],
      [ids.captura[0], true],
      [ids.captura[1], true],
      [ids.tpv, false],
    ])
    // Sólo lo de la terminal cuenta como «salió por fuera después de retirarlo».
    expect(estado.paquetes[0]).toMatchObject({ devueltoCents: 90000, devueltoFueraDespuesDelRetiroCents: 5000 })
    expect(estado.paquetes[0].cobros[1].devolucionesPrevias.map(d => d.origen)).toEqual(['Por fuera', 'Por fuera', 'Terminal'])
  })

  describe('qué cobros', () => {
    it('efectivo → PACK_EXTERNAL_CARD_ONLY', async () => {
      const deRegalo = await t.tarjeta(1500)
      const enLinea = await ensureReservationPrepaymentTender(prisma, t.venueId) // hz:fa9494ad:D14
      for (const f of [
        await t.folio(),
        await t.folio({ cobros: [{ method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' }] }),
        await t.folio({ tarjeta: deRegalo }),
        await t.folio({
          cobros: [{ method: 'OTHER', source: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderTypeId: enLinea.id, tenderRevision: 1 }],
        }),
      ])
        rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100000 })), 400, 'PACK_EXTERNAL_CARD_ONLY', {
          message: textoDePaquete('PACK_EXTERNAL_CARD_ONLY'),
        })
    })

    it.each<[string, DatosDelCobro]>([
      ['otra terminal', { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'Tarjeta (terminal externa)' }],
      ['en línea', { method: 'CREDIT_CARD', source: 'WEB', fundsFlow: 'AVOQADO_PROCESSED' }],
    ])('tarjeta de %s → se anota por el mismo medio', async (_caso, cobro) => {
      const f = await t.folio({ cobros: [cobro] })
      const { refundPaymentIds } = bien(await capturar(f, { paquetes: 100000 }))
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: refundPaymentIds[0] } })).toMatchObject({
        method: cobro.method,
        fundsFlow: cobro.fundsFlow,
      })
    })

    it('el cobro o el paquete de otro folio → 404', async () => {
      const [f, otro] = [await t.folio({ cobros: [tarjeta(1000)] }), await t.folio({ cobros: [tarjeta(1000)] })]
      rechazo(await sinTocar(f, () => capturar({ ...f, pagos: otro.pagos }, { paquetes: 1000 })), 404, undefined, {
        message: 'Este cobro no es de la cuenta del paquete',
      })
      const vista = await hoja(f)
      vista.paquetes.push({ ...vista.paquetes[0], orderItemId: otro.linea })
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: [[otro.linea, 1000]], vista })), 404, undefined, {
        message: 'Este folio no tiene ese paquete',
      })
    })
  })

  describe('el comprobante', () => {
    it('el mismo comprobante otra vez (con espacios y minúsculas) → PACK_EXTERNAL_DUPLICATE', async () => {
      const f = await t.folio({ paquetes: 2, cobros: [tarjeta(1000), tarjeta(1000)] })
      const vieja = await hoja(f)
      bien(await capturar(f, { paquetes: 50000, numero: 'AB-1234' }))
      const [captura] = await capturas(f)
      const hora = formatInTimeZone(captura.createdAt, 'America/Mexico_City', 'HH:mm')
      const otra = await t.persona()
      for (const vista of [await hoja(f), vieja])
        rechazo(
          await sinTocar(f, () => capturar(f, { paquetes: 10000, numero: ' ab 12.34 ', token: otra.token, vista })),
          409,
          'PACK_EXTERNAL_DUPLICATE',
          { details: { quién: 'Lupita Prueba', 'hh:mm': hora }, message: `Esta devolución ya se registró · Lupita Prueba · ${hora}` },
        )
    })

    it('dos cobros con la misma tarjeta ···4242: el mismo comprobante en el otro cobro → PACK_EXTERNAL_DUPLICATE y no se escribe nada', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(550, { tipAmount: D(20) }), tarjeta(550, { tipAmount: D(20) })] })
      const vieja = await hoja(f)
      bien(await capturar(f, { paquetes: 8000, propina: 500, numero: 'BN-77' }))
      const [captura] = await capturas(f)
      const hora = formatInTimeZone(captura.createdAt, 'America/Mexico_City', 'HH:mm')
      for (const vista of [await hoja(f), vieja])
        rechazo(
          await sinTocar(f, () => capturar(f, { paquetes: 8000, propina: 500, numero: 'bn 77', cobro: 1, vista })),
          409,
          'PACK_EXTERNAL_DUPLICATE',
          { details: { quién: 'Lupita Prueba', 'hh:mm': hora } },
        )
      // Con otro número sí es otra devolución; y el mismo número en OTRO folio, también.
      bien(await capturar(f, { paquetes: 8000, numero: 'BN-78', cobro: 1 }))
      bien(await capturar(await t.folio({ cobros: [tarjeta(1000)] }), { paquetes: 8000, numero: 'BN-77' }))
    })

    it('sin número y sin descripción → 400', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      for (const o of [{ numero: null }, { numero: ' -- ' }, { numero: null, descripcion: '   ' }])
        rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100000, ...o })), 400, undefined, {
          message: expect.stringMatching(/número de la devolución/),
        })
      bien(await capturar(f, { paquetes: 60000, numero: null, descripcion: 'El banco, ayer' }))
      // Dos sin número no chocan entre sí.
      bien(await capturar(f, { paquetes: 40000, numero: null, descripcion: 'El banco, hoy' }))
      expect((await capturas(f)).map(c => [c.receiptNumber, c.description])).toEqual([
        [null, 'El banco, ayer'],
        [null, 'El banco, hoy'],
      ])
    })

    it('un comprobante que repite un renglón → 400', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      rechazo(
        await sinTocar(f, () =>
          capturar(f, {
            paquetes: [
              [f.linea, 10000],
              [f.linea, 20000],
            ],
          }),
        ),
        400,
        undefined,
        { message: expect.stringMatching(/repite/) },
      )
    })

    it('un comprobante en $0 → 400', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      rechazo(await sinTocar(f, () => capturar(f, {})), 400, undefined)
    })
  })

  describe('la llave', () => {
    it('reenvío con la misma llave → el mismo resultado', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
      const vista = await hoja(f)
      const o = { paquetes: 60000, loDemas: 5000, numero: 'REENVIO-1', llave: randomUUID(), vista }
      const primera = bien(await capturar(f, o))
      bien(await capturar(f, { paquetes: 40000 }))
      expect(bien(await sinTocar(f, () => capturar(f, o)))).toEqual(primera)
      // La misma llave con otros datos no es esa captura.
      rechazo(await sinTocar(f, () => capturar(f, { ...o, loDemas: 4000 })), 409, 'IDEMPOTENCY_KEY_REUSED')
    })

    it('un intento rechazado no deja su llave: corregido, pasa con ella', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      const llave = randomUUID()
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100001, llave })), 400, 'PACK_OVER_LINE')
      bien(await capturar(f, { paquetes: 100000, llave }))
    })

    it('venta con comisión y referido → la captura encola las dos reversas; el reenvío no las duplica', async () => {
      const esquema = await prisma.commissionConfig.create({
        data: {
          venueId: t.venueId,
          name: 'Comisión 10 %',
          createdById: t.staffId,
          recipient: 'PROCESSOR',
          defaultRate: D(0.1),
          includeTax: true,
          categoryIds: [],
          effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        },
      })
      try {
        const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
        await prisma.$transaction(tx => enqueuePaymentCommissionInTx(tx, f.pagos[0].id))
        const original = await prisma.paymentEffect.findFirstOrThrow({ where: { paymentId: f.pagos[0].id, kind: 'COMMISSION' } })
        await correrEfecto(original.id)
        const referido = await prisma.referral.create({
          data: {
            venueId: t.venueId,
            qualifyingOrderId: f.orderId,
            status: 'QUALIFIED',
            referrerCustomerId: await t.clienta(),
            referredCustomerId: t.clienteDeLaCuenta,
          },
        })

        const o = { paquetes: 100000, loDemas: 10000, llave: randomUUID(), numero: 'COMISION-1', vista: await hoja(f) }
        const { refundPaymentIds } = bien(await capturar(f, o))
        expect(bien(await sinTocar(f, () => capturar(f, o))).refundPaymentIds).toEqual(refundPaymentIds)

        const efectos = (kind: string) =>
          prisma.paymentEffect.findMany({ where: { paymentId: { in: refundPaymentIds }, kind }, orderBy: { createdAt: 'asc' }, take: 10 })
        const [comisiones, referidos] = [await efectos('COMMISSION'), await efectos('REFERRAL')]
        for (const filas of [comisiones, referidos]) expect(filas.map(e => e.paymentId)).toEqual(refundPaymentIds)
        expect(comisiones.map(e => Number((e.payload as any).netCommission))).toEqual([-100, -10])
        // Y no son filas muertas: el trabajador las cumple.
        for (const e of [...comisiones, ...referidos]) await correrEfecto(e.id)
        expect((await prisma.referral.findUniqueOrThrow({ where: { id: referido.id } })).status).toBe('VOID')
      } finally {
        await prisma.commissionCalculation.deleteMany({ where: { venueId: t.venueId } })
        await prisma.commissionConfig.delete({ where: { id: esquema.id } })
      }
    })
  })

  describe('los topes se miden antes de escribir', () => {
    it('$700 de un paquete de $1,000 sin otras devoluciones → pasa (los topes se miden antes de escribir)', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      bien(await capturar(f, { paquetes: 70000 }))
      expect(await devueltoDe(f)).toEqual({ unidades: 1, centavos: 70000 })
      expect((await hoja(f)).paquetes[0]).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 70000, devolverMas: false })
    })

    it('$700 ya devueltos de un paquete de $1,000 → otro comprobante de $400 por ese paquete → PACK_OVER_LINE, aunque al cobro le quede', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
      bien(await capturar(f, { paquetes: 70000 }))
      expect((await hoja(f)).paquetes[0].cobros[0].quedanVentaCents).toBe(40000)
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 40000 })), 400, 'PACK_OVER_LINE', {
        details: { n: '300.00' },
        message: 'A este paquete sólo le quedan $300.00 por devolver.',
      })
    })

    it('pasa de lo que le queda al cobro → el rechazo dice cuánto cabe', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(600), { pesos: 500 }] })
      for (const o of [{ paquetes: 70000 }, { paquetes: 55000, loDemas: 5001 }])
        rechazo(await sinTocar(f, () => capturar(f, o)), 400, undefined, { message: expect.stringContaining('$600.00') })
      // Con algo ya devuelto, lo que queda.
      await terminal(f, 10000)
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 60000 })), 400, undefined, { message: expect.stringContaining('$500.00') })
    })

    it('cobro de $600 con tarjeta + $500 en efectivo, los dos por importe: comprobante de la tarjeta con $50 en «Lo demás» → pasa contra lo que le queda a la tarjeta', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(600), { pesos: 500 }] })
      bien(await capturar(f, { paquetes: 55000, loDemas: 5000 }))
      expect(await importes(f)).toEqual([
        [-55000, 0],
        [-5000, 0],
      ])
    })

    it('$700 de paquete + $100 de propina en un cobro de $1,000 sin propina → rechaza antes de retirar, aunque el total cabe', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 70000, propina: 10000 })), 400, undefined, {
        message: expect.stringMatching(/\$0\.00 de propina/),
      })
      // Y al revés: la venta tampoco se come la propina.
      const g = await t.folio({ shake: true, cobros: [tarjeta(600, { tipAmount: D(100) }), { pesos: 500 }] })
      rechazo(await sinTocar(g, () => capturar(g, { paquetes: 65000 })), 400, undefined, { message: expect.stringContaining('$600.00') })
      bien(await capturar(g, { paquetes: 60000, propina: 10000 }))
    })

    it('folio sólo abonado → PACK_NOT_PAID', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(400)] })
      for (const o of [{ paquetes: 40000 }, { loDemas: 10000 }])
        rechazo(await sinTocar(f, () => capturar(f, o)), 400, 'PACK_NOT_PAID', { message: textoDePaquete('PACK_NOT_PAID') })
      expect(await compraDe(f.linea)).toBeNull()
    })
  })

  describe('el renglón cuenta una sola unidad', () => {
    it('$600 por la puerta y luego un comprobante de $400 del mismo paquete → el renglón queda con 1 unidad devuelta', async () => {
      const f = await t.folio({ cobros: [{ pesos: 600 }, tarjeta(400)] })
      expect((await puerta(f, { centavos: 60000 })).status).toBe(201)
      const decision = await decisionDe(f.linea)
      bien(await capturar(f, { paquetes: 40000, cobro: 1 }))
      expect(await devueltoDe(f)).toEqual({ unidades: 1, centavos: 100000 })
      // Ya lo había retirado la puerta: sólo asienta.
      expect(await decisionDe(f.linea)).toEqual(decision)
    })

    it('un comprobante de $400 y luego otro de $600 del mismo paquete → 1 unidad devuelta', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)] })
      bien(await capturar(f, { paquetes: 40000 }))
      bien(await capturar(f, { paquetes: 60000 }))
      expect(await devueltoDe(f)).toEqual({ unidades: 1, centavos: 100000 })
      expect(await prisma.creditTransaction.count({ where: { creditPackPurchaseId: f.compraId!, type: 'REFUND' } })).toBe(1)
    })
  })

  describe('las clases', () => {
    it('el ilimitado se usó mientras → PACK_CLASSES_CHANGED', async () => {
      const f = await t.folio({ cobros: [tarjeta(1000)], saldos: [{ total: ILIMITADO, restantes: ILIMITADO, unlimited: true }] })
      const vista = await hoja(f)
      await redeemItemManually(t.venueId, f.saldoId!, t.gerente.staffVenueId, 'prueba')
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100000, vista })), 409, 'PACK_CLASSES_CHANGED')
      bien(await capturar(f, { paquetes: 100000 }))
      expect((await decisionDe(f.linea)).clasesRetiradas).toEqual([{ productId: t.yoga, cantidad: null }])
    })

    it('dos paquetes y sólo las clases del segundo cambiaron → no se retira ninguno ni queda asiento', async () => {
      const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
      const [a, b] = f.lineas
      const vista = await hoja(f)
      const saldo = (await compraDe(b))!.itemBalances[0].id
      await redeemItemManually(t.venueId, saldo, t.gerente.staffVenueId, 'prueba')
      rechazo(
        await sinTocar(f, () =>
          capturar(f, {
            vista,
            paquetes: [
              [a, 100000],
              [b, 100000],
            ],
          }),
        ),
        409,
        'PACK_CLASSES_CHANGED',
      )
    })

    it('paquete retenido + comprobante → compra REFUNDED en 0 y su CREDIT_PACK_LINE_HELD cerrado en la misma tx', async () => {
      const f = await t.folio({ retenido: true, cobros: [tarjeta(1000)] })
      bien(await capturar(f, { paquetes: 100000 }))
      expect(await compraDe(f.linea)).toMatchObject({
        status: 'REFUNDED',
        itemBalances: [{ productId: t.yoga, originalQuantity: 10, remainingQuantity: 0 }],
      })
      expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `order-item:${f.linea}` } })).toMatchObject({
        resolvedAt: expect.any(Date),
        resolvedBy: t.staffId,
        resolutionKind: 'DEVUELTO',
      })
    })

    it('captura de un paquete retenido con el folio a nombre de otro cliente → la compra a nombre de la titular', async () => {
      const titular = await t.clienta()
      const f = await t.folio({ retenido: true, titular, cobros: [tarjeta(1000)] })
      await prisma.order.update({ where: { id: f.orderId }, data: { customerId: await t.clienta() } })
      bien(await capturar(f, { paquetes: 100000 }))
      expect((await compraDe(f.linea))!.customerId).toBe(titular)
    })

    it('captura de un paquete retenido sin titular ni cliente → PACK_NO_TITULAR', async () => {
      const f = await t.folio({ retenido: true, titular: null, cliente: null, cobros: [tarjeta(1000)] })
      rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100000 })), 409, 'PACK_NO_TITULAR', {
        message: textoDePaquete('PACK_NO_TITULAR'),
      })
    })
  })

  describe('el caso de la cuenta', () => {
    it('un comprobante de $300 sólo de «Lo demás» en un folio de $1,100 → el paquete conserva sus clases y su caso queda abierto con $200', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
      bien(await capturar(f, { loDemas: 30000 }))
      expect(await compraDe(f.linea)).toMatchObject({ status: 'ACTIVE', itemBalances: [{ remainingQuantity: 10 }] })
      expect(await casoDe(f)).toMatchObject({ resolvedAt: null, amount: D(200) })
    })

    it('el caso que abrió la captura la enseña como evidencia, con quién la registró; la de la terminal, con su origen; la pura propina, no', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(600, { tipAmount: D(40) }), { pesos: 500 }] })
      const [soloPropina] = bien(await capturar(f, { propina: 1000 })).refundPaymentIds
      const [porFuera] = bien(await capturar(f, { loDemas: 30000, propina: 2000 })).refundPaymentIds
      const visto = await hoja(f)
      expect(visto.devolucionesDelFolio.map(d => d.refundPaymentId)).toEqual([soloPropina, porFuera])
      const laDeFuera = {
        refundPaymentId: porFuera,
        amountCents: 30000, // sin los $20 de propina: lo que bajó lo conservado
        at: expect.any(String),
        terminal: null,
        last4: null,
        origen: 'POR_FUERA',
        quien: 'Lupita Prueba',
      }
      expect(visto.caso).toEqual({ faltanteCents: 20000, conservadoVentaCents: 80000, pideCents: 100000, evidencia: [laDeFuera] })
      // «Devolver paquete» manda al caso sin culpar a la terminal.
      rechazo(await sinTocar(f, () => puerta(f, { centavos: 10000, cobro: 1 })), 409, 'PACK_RULE_BROKEN', {
        message: 'Ya salió dinero de este paquete: resuélvelo en el caso del folio.',
      })

      // La terminal reparte sus $100 entre la venta ($600) y la propina ($40) de ese cobro: de venta son $93.75.
      const r = await terminal(f, 10000)
      const caso = (await hoja(f)).caso!
      expect(caso.evidencia).toEqual([
        laDeFuera,
        { refundPaymentId: r.id, amountCents: 9375, at: expect.any(String), terminal: 'Terminal 2', last4: '4242', origen: 'TERMINAL' },
      ])
      // Lo que conserva la cuenta más la evidencia es lo que se cobró de venta: $1,100.
      expect(caso.conservadoVentaCents + caso.evidencia.reduce((s, e) => s + e.amountCents, 0)).toBe(110000)
    })

    it('la captura que retira el paquete deja en 0 lo que el negocio había absorbido', async () => {
      const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
      await terminal(f, 50000)
      await prisma.folioPackAbsorption.create({
        data: { venueId: t.venueId, orderId: f.orderId, absorbedCents: 40000, faltanteVistoCents: 40000, staffId: t.staffId },
      })
      bien(await capturar(f, { paquetes: 50000 }))
      expect((await compraDe(f.linea))!.status).toBe('REFUNDED')
      expect((await prisma.folioPackAbsorption.findUniqueOrThrow({ where: { orderId: f.orderId } })).absorbedCents).toBe(0)
      expect((await casoDe(f))!.resolvedAt).not.toBeNull()
    })

    it('con la regla rota y el paquete ya retirado → sólo asienta y cierra el caso', async () => {
      const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
      const [a, b] = f.lineas
      await terminal(f, 150000)
      await retirar(f, a)
      // Retirado A, los $500 que quedan no cubren los $1,000 de B: el caso sigue abierto.
      expect(await casoDe(f)).toMatchObject({ resolvedAt: null, amount: D(500) })
      const decisionDeA = await decisionDe(a)

      const { refundPaymentIds } = bien(
        await capturar(f, {
          paquetes: [
            [a, 30000],
            [b, 20000],
          ],
        }),
      )
      expect(refundPaymentIds).toHaveLength(1)
      // A ya estaba retirado: sólo se asienta lo suyo. B seguía vivo: se retira.
      expect(await decisionDe(a)).toEqual(decisionDeA)
      expect(await prisma.creditTransaction.count({ where: { creditPackPurchase: { orderItemId: a }, type: 'REFUND' } })).toBe(1)
      expect([await devueltoDe(f, a), await devueltoDe(f, b)]).toEqual([
        { unidades: 1, centavos: 30000 },
        { unidades: 1, centavos: 20000 },
      ])
      expect((await decisionDe(b)).origen).toBe('POR_FUERA')
      expect(await casoDe(f)).toMatchObject({ resolvedAt: expect.any(Date), resolvedBy: t.staffId, resolutionKind: 'EXPLICADO' })
    })

    it('folio que conserva $1,400 con dos paquetes de $1,000 vivos: comprobante de $600 del A → el caso queda abierto con $200 para B, con su mismo plazo y su escalado, sin cerrarse a medio camino', async () => {
      // Con un asiento y con dos: a medio camino (retirado A, o con sólo el primer asiento) la cuenta sí alcanzaría para B.
      for (const comprobante of [{ paquetes: 60000 }, { paquetes: 30000, loDemas: 30000 }]) {
        const f = await t.folio({ paquetes: 2, cobros: [tarjeta(2000)] })
        await terminal(f, 60000)
        const abierto = (await casoDe(f))!
        expect(abierto).toMatchObject({ resolvedAt: null, amount: D(600) })
        const [dueAt, escalatedAt] = [new Date(Date.now() - 3_600_000), new Date(Date.now() - 1_800_000)]
        await prisma.moneyAnomaly.update({ where: { id: abierto.id }, data: { dueAt, escalatedAt } })

        bien(await capturar(f, comprobante))
        const caso = (await casoDe(f))!
        expect(caso).toMatchObject({ id: abierto.id, resolvedAt: null, resolvedBy: null, amount: D(200), dueAt, escalatedAt })
        expect((caso.observedState as any).historial).toEqual([])
        const visto = (await hoja(f)).caso!
        expect(visto).toMatchObject({ faltanteCents: 20000, conservadoVentaCents: 80000, pideCents: 100000 })
        // Lo del propio paquete A no causó el faltante: no es evidencia. «Lo demás» sí.
        expect(visto.evidencia.map(e => [e.origen, e.amountCents])).toEqual([
          ['TERMINAL', 60000],
          ...(comprobante.loDemas ? [['POR_FUERA', comprobante.loDemas]] : []),
        ])
      }
    })
  })

  it('una devolución nueva mientras capturaba → PACK_NEW_REFUND', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const vista = await hoja(f)
    await terminal(f, 10000)
    rechazo(await sinTocar(f, () => capturar(f, { paquetes: 50000, vista })), 409, 'PACK_NEW_REFUND')
    bien(await capturar(f, { paquetes: 50000 }))
  })

  it('no quita puntos ni sellos', async () => {
    await prisma.loyaltyConfig.create({
      data: {
        venueId: t.venueId,
        active: true,
        pointsPerDollar: 1,
        pointsPerVisit: 0,
        stampsEnabled: true,
        stampsRequired: 100,
        maxStampsPerDay: 0,
      },
    })
    try {
      const ana = await t.clienta()
      const f = await t.folio({ shake: true, cliente: ana, cobros: [tarjeta(1100)] })
      await prisma.order.update({
        where: { id: f.orderId },
        data: { loyaltyEligibleAt: new Date(), orderCustomers: { create: { customerId: ana, isPrimary: true } } },
      })
      const premios = async () => ({
        puntos: (await prisma.customer.findUniqueOrThrow({ where: { id: ana } })).loyaltyPoints,
        sellos: (await prisma.stampCard.aggregate({ where: { customerId: ana }, _sum: { stampsEarned: true } }))._sum.stampsEarned ?? 0,
      })
      const premiada = await awardLoyaltyForPaidOrder({
        venueId: t.venueId,
        orderId: f.orderId,
        orderTotal: 1100,
        legacyCustomer: { id: ana, firstName: 'Ana', lastName: 'Prueba' },
      })
      expect(premiada.complete).toBe(true)
      expect(await premios()).toEqual({ puntos: 100, sellos: 1 })

      const { refundPaymentIds } = bien(await capturar(f, { paquetes: 100000, loDemas: 10000 }))
      const reversas = await prisma.paymentEffect.findMany({
        where: { paymentId: { in: refundPaymentIds }, kind: { in: ['LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'] } },
        take: 10,
      })
      expect(reversas).toHaveLength(4)
      for (const e of reversas) await correrEfecto(e.id)
      expect(await premios()).toEqual({ puntos: 100, sellos: 1 })
    } finally {
      await prisma.loyaltyConfig.deleteMany({ where: { venueId: t.venueId } })
    }
  })

  it('sin payments:refund o sin creditPacks:delete → 403; sin sesión → 401; una llave mal formada → 400', async () => {
    const f = await t.folio({ cobros: [tarjeta(1000)] })
    const vista = await hoja(f)
    const soloReembolsa = await t.persona('CASHIER', ['orders:read', 'payments:read', 'payments:refund'])
    const soloRetira = await t.persona('WAITER', ['orders:read', 'payments:read', 'creditPacks:delete'])
    for (const { token } of [soloReembolsa, soloRetira])
      expect((await sinTocar(f, () => capturar(f, { paquetes: 100000, vista, token }))).status).toBe(403)
    expect((await capturar(f, { paquetes: 100000, vista, token: 'nada' })).status).toBe(401)
    rechazo(await sinTocar(f, () => capturar(f, { paquetes: 100000, vista, llave: 'corta' })), 400, undefined)
  })
})

describe('hz:433063d4:D18 · las acciones que piden dos permisos los deciden con UNA lectura del puesto', () => {
  it.each(['/:orderItemId/refund', '/external-refund', '/absorb'])(
    '%s lee de una vez TODOS los permisos de la puerta: nadie que pregunte después encuentra uno sin leer',
    async ruta => {
      const capa = rutasDelFolio.stack.find((c: any) => c.route?.path === ruta) as any
      const req: any = {
        params: { venueId: t.venueId },
        headers: {},
        method: 'POST',
        authContext: { userId: t.gerente.id, venueId: t.venueId, role: 'MANAGER' },
      }
      const seguir = jest.fn()
      await capa.route.stack[0].handle(req, {}, seguir)
      expect(seguir).toHaveBeenCalledWith()
      expect(Object.keys(req.permisosLeidos).sort()).toEqual([...PERMISOS_DEL_FOLIO].sort())
    },
  )

  const enviarAbsorber = (f: Folio, vista: EstadoDelPaqueteEnElFolio, token: string) =>
    request(server)
      .post(`${ruta(f)}/absorb`)
      .set('Authorization', `Bearer ${token}`)
      .send({ idempotencyKey: randomUUID(), faltanteVistoCents: vista.caso!.faltanteCents })

  it.each([
    {
      accion: 'Devolver paquete',
      dos: ['payments:refund', 'creditPacks:delete'],
      sembrar: () => t.folio(),
      hacer: (f: Folio, vista: EstadoDelPaqueteEnElFolio, token: string) => puerta(f, { centavos: 50000, vista, token }),
    },
    {
      accion: 'Ya se devolvió por fuera',
      dos: ['payments:refund', 'creditPacks:delete'],
      sembrar: () => t.folio({ cobros: [tarjeta(1000)] }),
      hacer: (f: Folio, vista: EstadoDelPaqueteEnElFolio, token: string) => capturar(f, { paquetes: 50000, vista, token }),
    },
    {
      accion: 'El negocio absorbe',
      dos: ['creditPacks:delete', 'payments:read'],
      sembrar: async () => {
        const f = await t.folio({ cobros: [tarjeta(1000)] })
        await terminal(f, 30000)
        return f
      },
      hacer: enviarAbsorber,
    },
  ])('«$accion»: el dueño cambia el puesto en medio y nunca tuvo los dos juntos → 403 sin escribir', async ({ dos, sembrar, hacer }) => {
    const f = await sembrar()
    const vista = await hoja(f)
    const { token } = await cajeraDeDosPermisos()
    const leer = prisma.venueRolePermission.findUnique.bind(prisma.venueRolePermission)
    let lecturas = 0
    // Cada lectura del puesto encuentra uno solo de los dos: el primero antes del cambio, el otro después.
    const espia = jest.spyOn(prisma.venueRolePermission, 'findUnique').mockImplementation((async (args: never) => {
      const fila = await leer(args)
      return fila && { ...fila, exactPermissions: [dos[lecturas++ % 2]] }
    }) as never)
    try {
      const res = await sinTocar(f, () => hacer(f, vista, token))
      expect([res.status, res.body.code]).toEqual([403, 'PERMISSION_DENIED'])
      expect(lecturas).toBe(1)
    } finally {
      espia.mockRestore()
    }
    // Con los dos juntos, pasa.
    expect((await hacer(f, vista, token)).status).toBeLessThan(300)
  })
})

describe('hz:433063d4:D18 · «Ya se devolvió por fuera» · a la vez', () => {
  const RONDAS = 4
  sinReintentoPorInterbloqueo()

  it('«Ya se devolvió por fuera» de dos paquetes (A y B, mandados en orden B, A) mientras se cancela una cita pagada con saldos de A y B (Promise.all) → las dos terminan', async () => {
    /** Un folio con A y B, y una cita de la titular pagada con una clase de cada uno. `[A, B]` por el id de su saldo. */
    const preparar = async () => {
      const titular = await t.clienta()
      const f = await t.folio({ paquetes: 2, titular, cobros: [tarjeta(2000)] })
      const porSaldo = (
        await Promise.all(f.lineas.map(async linea => ({ linea, saldo: (await compraDe(linea))!.itemBalances[0].id })))
      ).sort((x, y) => (x.saldo < y.saldo ? -1 : 1))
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
      await prisma.$transaction(tx =>
        redeemCreditsForReservation(tx, {
          venueId: t.venueId,
          reservationId: cita.id,
          confirmationCode: cita.confirmationCode,
          balanceIds: porSaldo.map(x => x.saldo),
          creditsPerBalance: 1,
          customerId: titular,
        }),
      )
      const vista = await hoja(f)
      expect(vista.paquetes.map(p => p.compra!.clases[0].restantes)).toEqual([9, 9])
      return {
        f,
        primerSaldo: porSaldo[0].saldo,
        comprobante: () => capturar(f, { vista, paquetes: [...porSaldo].reverse().map(({ linea }) => [linea, 90000]) }),
        cancelar: () =>
          asentar(
            refundCreditsForReservation({
              venueId: t.venueId,
              reservationId: cita.id,
              startsAt,
              policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
            }),
          ),
      }
    }
    type Escena = Awaited<ReturnType<typeof preparar>>
    /** Las dos terminan; si la cita regresó sus clases antes, el gerente lo ve y no se retira nada. */
    const terminaron = async ({ f }: Escena, captura: { status: number; body: any }, cita: Awaited<ReturnType<typeof asentar>>) => {
      expect(cita).toEqual({ ok: true, error: null })
      const compras = await Promise.all(f.lineas.map(compraDe))
      const [status, restantes] = [compras.map(c => c!.status), compras.map(c => c!.itemBalances[0].remainingQuantity)]
      if (captura.status === 201)
        expect([status, restantes]).toEqual([
          ['REFUNDED', 'REFUNDED'],
          [0, 0],
        ])
      else {
        rechazo(captura, 409, 'PACK_CLASSES_CHANGED')
        expect([status, restantes]).toEqual([
          ['ACTIVE', 'ACTIVE'],
          [10, 10],
        ])
        expect(await devoluciones(f)).toHaveLength(0)
      }
    }
    for (let ronda = 0; ronda < RONDAS; ronda++) {
      const e = await preparar()
      const [captura, cita] = await Promise.all([e.comprobante(), e.cancelar()])
      await terminaron(e, captura, cita)
    }
    // En fila sobre el primer saldo, con cada una delante: la que los tomara por renglón (B y luego A) se trabaría con la cita.
    for (const primeroLaCita of [true, false]) {
      const e = await preparar()
      const tomar = (tx: Prisma.TransactionClient) =>
        tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id = ${e.primerSaldo} FOR UPDATE`
      const r = await enFila(tomar, primeroLaCita ? [e.cancelar, e.comprobante] : [e.comprobante, e.cancelar])
      const [captura, cita] = primeroLaCita ? [r[1], r[0]] : r
      await terminaron(e, captura, cita)
      expect(captura.status).toBe(primeroLaCita ? 409 : 201)
    }
  })

  it('otro gerente devuelve parte del paquete desde el primer cobro mientras se captura el comprobante del segundo → PACK_NEW_REFUND', async () => {
    const b = await t.persona()
    const f = await t.folio({ cobros: [{ pesos: 600 }, tarjeta(400)] })
    const vista = await hoja(f)
    const [otra, captura] = await enFila(laCuenta(f), [
      () => puerta(f, { centavos: 30000, vista, token: b.token }),
      () => capturar(f, { paquetes: 40000, cobro: 1, vista }),
    ])
    expect(otra.status).toBe(201)
    rechazo(captura, 409, 'PACK_NEW_REFUND')
    expect(await importes(f)).toEqual([[-30000, 0]])
    expect([await capturas(f), await prisma.idempotencyRequest.count({ where: { endpoint: { contains: f.orderId } } })]).toEqual([[], 0])
  })

  it('la TPV registra su devolución mientras la captura espera la cuenta → PACK_NEW_REFUND', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const vista = await hoja(f)
    const [tpv, captura] = await enFila(laCuenta(f), [() => asentar(terminal(f, 10000)), () => capturar(f, { paquetes: 50000, vista })])
    expect(tpv).toEqual({ ok: true, error: null })
    rechazo(captura, 409, 'PACK_NEW_REFUND')
    expect((await compraDe(f.linea))!.status).toBe('ACTIVE')
    expect(await importes(f)).toEqual([[-10000, 0]])
  })

  it('la misma llave dos veces a la vez (doble clic con la red lenta) → una sola captura y las dos respuestas son ella', async () => {
    const f = await t.folio({ shake: true, cobros: [tarjeta(1100)] })
    const o = { paquetes: 100000, loDemas: 5000, llave: randomUUID(), numero: 'DOBLE-CLIC', vista: await hoja(f) }
    const [x, y] = await enFila(laCuenta(f), [() => capturar(f, o), () => capturar(f, o)])
    expect(bien(x)).toEqual(bien(y))
    expect(await capturas(f)).toHaveLength(1)
    expect(await devoluciones(f)).toHaveLength(2)
  })

  it('dos gerentes capturan el mismo comprobante a la vez → sale uno; el otro PACK_EXTERNAL_DUPLICATE con quién y la hora', async () => {
    const b = await t.persona()
    const f = await t.folio({ cobros: [tarjeta(1000)] })
    const vista = await hoja(f)
    const [x, y] = await enFila(laCuenta(f), [
      () => capturar(f, { paquetes: 50000, numero: 'MISMO-1', vista }),
      () => capturar(f, { paquetes: 50000, numero: 'mismo1', vista, token: b.token }),
    ])
    bien(x)
    rechazo(y, 409, 'PACK_EXTERNAL_DUPLICATE', { details: { quién: 'Lupita Prueba', 'hh:mm': expect.stringMatching(/^\d\d:\d\d$/) } })
    expect(await importes(f)).toEqual([[-50000, 0]])
  })

  it('dos gerentes capturan el mismo comprobante a la vez, cada uno en otro cobro del folio → sale uno', async () => {
    const b = await t.persona()
    const f = await t.folio({ cobros: [tarjeta(500), tarjeta(500)] })
    const vista = await hoja(f)
    const [x, y] = await enFila(laCuenta(f), [
      () => capturar(f, { paquetes: 20000, numero: 'MISMO-2', vista }),
      () => capturar(f, { paquetes: 20000, numero: 'mismo2', vista, cobro: 1, token: b.token }),
    ])
    bien(x)
    rechazo(y, 409, 'PACK_EXTERNAL_DUPLICATE')
    expect(await importes(f)).toEqual([[-20000, 0]])
  })
})
