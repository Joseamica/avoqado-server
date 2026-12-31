// tests/integration/dashboard/ligaConDescuento.integration.test.ts
/**
 * Descuento en ligas de pago, T6 (spec 2026-10-24 «Al pagar»): la venta de una liga con descuento lo guarda COMO descuento —
 * `Order.discountAmount` y una fila `OrderDiscount` con su reparto de cuenta—, construida SÓLO con la sesión de pago
 * (`metadata.descuento`, T5). El cobro, la lealtad y la comisión van sobre el neto sin propina; la factura (directa y la foto
 * de la global) lleva la base y el descuento; el recibo por correo, subtotal y descuento. Postgres REAL.
 *
 * Correr: TEST_DATABASE_URL=<base desechable> npx jest --selectProjects integration --runInBand \
 *   --runTestsByPath tests/integration/dashboard/ligaConDescuento.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import { subMonths } from 'date-fns'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import {
  completeCharge,
  finalizeMercadoPagoCheckout,
  finalizePaymentLinkCheckout,
  getSessionStatus,
  sendPaymentLinkReceiptEmail,
} from '@/services/dashboard/paymentLink.service'
import { ticketTotalsDelSnapshot } from '@/services/shared/ticketTotals'
import { loadDepositCandidates } from '@/services/dashboard/bankReconciliation.service'
import { issueRefund, type AbonarSaldoAFavor } from '@/services/dashboard/refund.dashboard.service'
import { abonarSaldoAFavorEnTx } from '@/services/giftCards/giftCardLedger'
import { prepararMediosDeSaldoAFavor } from '@/services/storeCredit/storeCreditTender'
import { seedDefaultMappings } from '@/services/fiscal/accountMapping.service'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { generatePoliciesForVenue } from '@/services/fiscal/autoPosting.service'
import { seedBaseChart } from '@/services/fiscal/chartOfAccounts.service'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { ORDER_SELECT, ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import logger from '@/config/logger'
import { importesDeLasFilas } from '@/services/shared/repartoDescuento'
import { RENGLON_PARA_REPARTO_SELECT } from '@/services/shared/repartoDescuentoTx'
import { borrarMundoComisiones, categoria, crearMundoComisiones, MundoComisiones, procesarEfectos } from '../commission/_mundoComisiones'

// Blumon E-commerce: el banco aprueba (la autorización real no es lo que se prueba aquí).
let autorizacion = 0
jest.mock('@/services/payments/provider-registry', () => ({
  ...jest.requireActual('@/services/payments/provider-registry'),
  getProvider: () => ({
    authorizeCardPayment: async () => ({ transactionId: `blu_${process.pid}_${++autorizacion}_${Date.now()}`, authorizationCode: 'A1' }),
  }),
}))

const PROVEEDOR = 'LIGA_DESC_PRUEBA'
type Camino = 'stripe' | 'blumon' | 'mercadopago'
const CAMINOS: Camino[] = ['stripe', 'blumon', 'mercadopago']

let m: MundoComisiones
let w: { canal: string; productos: { id: string; nombre: string; precio: number }[]; cliente: string; emailCliente: string; regla: string }
let n = 0

// La guarda de la base (nunca av-db-25 ni remota) la pone `integration-setup.ts` para todas las suites.
beforeEach(async () => {
  m = await crearMundoComisiones('liga-desc')
  const cat = await categoria(m)
  const producto = async (nombre: string, precio: number) => {
    const p = await prisma.product.create({
      data: {
        venueId: m.venueId,
        categoryId: cat,
        name: nombre,
        sku: `${m.key}-${nombre}`,
        price: new Prisma.Decimal(precio),
        satProductKey: '90101500',
        satUnitKey: 'H87',
      },
    })
    return { id: p.id, nombre, precio }
  }
  const proveedor = await prisma.paymentProvider.upsert({
    where: { code: PROVEEDOR },
    create: { code: PROVEEDOR, name: 'Liga con descuento (prueba)', type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  const canal = await prisma.ecommerceMerchant.create({
    data: {
      venueId: m.venueId,
      businessName: 'Liga con descuento',
      contactEmail: `${m.key}-canal@example.test`,
      publicKey: `pk_test_${m.key}`,
      secretKeyHash: `hash-${m.key}`,
      providerId: proveedor.id,
      providerCredentials: {},
    },
  })
  const emisor = await prisma.fiscalEmisor.create({
    data: { venueId: m.venueId, rfc: 'EKU9003173C9', legalName: 'ESCUELA KEMPER URGATE', regimenFiscal: '601', lugarExpedicion: '06000' },
  })
  await prisma.merchantFiscalConfig.create({
    data: {
      venueId: m.venueId,
      ecommerceMerchantId: canal.id,
      fiscalEmisorId: emisor.id,
      facturacionEnabled: true,
      autofacturaEnabled: true,
    },
  })
  const emailCliente = `${m.key}-cliente@example.test`
  const cliente = await prisma.customer.create({ data: { venueId: m.venueId, email: emailCliente, firstName: 'Clienta', active: true } })
  const regla = await prisma.discount.create({
    data: { venueId: m.venueId, name: 'Promo 15', type: 'PERCENTAGE', value: new Prisma.Decimal(15), scope: 'ORDER', active: true },
  })
  w = {
    canal: canal.id,
    productos: [await producto('Playera', 600), await producto('Gorra', 400)],
    cliente: cliente.id,
    emailCliente,
    regla: regla.id,
  }
})
afterEach(async () => {
  if (m?.venueId) {
    await prisma.journalEntry.deleteMany({ where: { venueId: m.venueId } })
    await prisma.accountMapping.deleteMany({ where: { organizationId: m.orgId } })
    await prisma.ledgerAccount.deleteMany({ where: { organizationId: m.orgId } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { fiscalEmisor: { venueId: m.venueId } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId: m.venueId } })
    // El sobre del saldo a favor: su libreta sólo se escribe.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.giftCardActivity.deleteMany({ where: { venueId: m.venueId } })
      await tx.giftCard.deleteMany({ where: { venueId: m.venueId } })
    })
  }
  await borrarMundoComisiones(m)
})
afterAll(() => prisma.paymentProvider.deleteMany({ where: { code: PROVEEDOR } }))

const foto = () => ({ v: 1, origen: 'CATALOGO', discountId: w.regla, type: 'PERCENTAGE', value: 15, name: 'Promo 15' })

/**
 * Una liga atribuida a Ana y pagada por `camino`, con la sesión como la deja la T5: `amount` = neto + propina y, sólo con
 * descuento, `metadata.descuento = { foto, descuento, base }`. Devuelve la orden que crea el finalizador.
 */
async function ligaPagada(
  camino: Camino,
  o: {
    productos: boolean
    descuento: boolean
    propina?: number
    /** El monto y la foto del descuento (default: Promo 15 → 150). */
    monto?: number
    foto?: Record<string, unknown>
    /** `metadata.descuento` tal cual (mal formado o que no cuadra); `amount` sigue saliendo de `descuento`/`monto`. */
    guardado?: unknown
    /** La comisión de Avoqado congelada en la sesión (Stripe y Mercado Pago; Blumon no la lee). */
    comisionCents?: number
  },
) {
  const propina = o.propina ?? 50
  const base = 1000
  const descuento = o.descuento ? (o.monto ?? 150) : 0
  const items = o.productos
    ? w.productos.map(p => ({ productId: p.id, productName: p.nombre, quantity: 1, unitPrice: p.precio, modifiers: [] }))
    : []
  const liga = await prisma.paymentLink.create({
    data: {
      shortCode: `${Math.random().toString(36).slice(2, 10)}${++n}`,
      venueId: m.venueId,
      ecommerceMerchantId: w.canal,
      createdById: m.owner,
      title: 'Liga con descuento',
      amountType: 'FIXED',
      amount: o.productos ? null : new Prisma.Decimal(base),
      purpose: o.productos ? 'ITEM' : 'PAYMENT',
      attributions: { create: [{ staffId: m.ana }] },
    },
  })
  const sessionId = camino === 'stripe' ? `pi_${m.key}_${n}` : `cs_${camino}_${m.key}_${n}`
  const metadata: Record<string, unknown> = {
    ...(propina > 0 ? { tipAmount: propina } : {}),
    ...(o.guardado !== undefined
      ? { descuento: o.guardado }
      : o.descuento
        ? { descuento: { foto: o.foto ?? foto(), descuento, base } }
        : {}),
    ...(o.productos ? { purpose: 'ITEM', items } : {}),
    ...(camino === 'blumon' ? { cardToken: 'tok_prueba', cvv: '123', maskedPan: '************4242', cardBrand: 'VISA' } : {}),
  }
  await prisma.checkoutSession.create({
    data: {
      sessionId,
      ecommerceMerchantId: w.canal,
      paymentLinkId: liga.id,
      amount: new Prisma.Decimal(base - descuento + propina),
      currency: 'MXN',
      applicationFeeCents: o.comisionCents,
      customerEmail: w.emailCliente,
      expiresAt: new Date(Date.now() + 86_400_000),
      // MP: el cierre sólo vende una sesión que MP ya aprobó (COMPLETED, cierre perdido 12-nov).
      status: camino === 'blumon' ? 'PROCESSING' : camino === 'mercadopago' ? 'COMPLETED' : 'PENDING',
      metadata: metadata as Prisma.InputJsonValue,
    },
  })
  if (camino === 'stripe') await finalizePaymentLinkCheckout({ stripeSessionId: sessionId, paymentIntentId: sessionId })
  else if (camino === 'blumon') await completeCharge(liga.shortCode, sessionId)
  else await finalizeMercadoPagoCheckout({ sessionId, mpPaymentId: `mp_${m.key}_${n}`, paymentTypeId: 'credit_card' })
  const orden = await prisma.order.findFirstOrThrow({
    where: { venueId: m.venueId, source: 'PAYMENT_LINK' },
    include: { orderDiscounts: true, items: { orderBy: { unitPrice: 'desc' } }, payments: true },
  })
  return { orden, liga, sessionId }
}

const txt = (d: Prisma.Decimal | null | undefined) => (d == null ? null : new Prisma.Decimal(d).toFixed(2))

describe('T6 · la venta de una liga con descuento guarda su descuento', () => {
  it.each(CAMINOS)(
    '🔴 %s: liga con productos 600 + 400 −15 % + propina 50 → orden 1000/150/900, fila con reparto, cobro 850',
    async camino => {
      const { orden } = await ligaPagada(camino, { productos: true, descuento: true })
      expect([txt(orden.subtotal), txt(orden.discountAmount), txt(orden.total), txt(orden.tipAmount), txt(orden.paidAmount)]).toEqual([
        '1000.00',
        '150.00',
        '900.00',
        '50.00',
        '900.00',
      ])
      expect(orden.orderDiscounts).toHaveLength(1)
      const fila = orden.orderDiscounts[0]
      expect({
        discountId: fila.discountId,
        type: fila.type,
        value: Number(fila.value),
        name: fila.name,
        amount: txt(fila.amount),
        isManual: fila.isManual,
        appliedById: fila.appliedById,
      }).toEqual({
        discountId: w.regla,
        type: 'PERCENTAGE',
        value: 15,
        name: 'Promo 15',
        amount: '150.00',
        isManual: false,
        appliedById: null,
      })
      const reparto = fila.reparto as { alcance: string; espejo: boolean; renglones: Record<string, number> }
      expect([reparto.alcance, reparto.espejo]).toEqual(['CUENTA', false])
      // El reparto suma el descuento entre los renglones (90 a la playera de 600, 60 a la gorra de 400).
      expect(orden.items.map(it => reparto.renglones[it.id])).toEqual([9000, 6000])
      expect(orden.payments.map(p => [txt(p.amount), txt(p.tipAmount)])).toEqual([['850.00', '50.00']])
      // El uso del descuento del catálogo, en la misma transacción.
      expect((await prisma.discount.findUniqueOrThrow({ where: { id: w.regla } })).currentUses).toBe(1)
      // Lealtad y métricas del cliente: el neto sin propina.
      expect(txt((await prisma.customer.findUniqueOrThrow({ where: { id: w.cliente } })).totalSpent)).toBe('850.00')
      // Comisión (10 %, «lo cobrado»): sobre 850, no sobre 1000.
      await procesarEfectos(m)
      const comision = await prisma.commissionCalculation.findFirstOrThrow({
        where: { venueId: m.venueId, paymentId: orden.payments[0].id },
      })
      expect([txt(comision.baseAmount), txt(comision.netCommission)]).toEqual(['850.00', '85.00'])
    },
  )

  it.each(CAMINOS)('%s: liga sin descuento → la orden y el cobro de hoy (sin fila, sin uso)', async camino => {
    const { orden } = await ligaPagada(camino, { productos: true, descuento: false })
    expect([txt(orden.subtotal), txt(orden.discountAmount), txt(orden.total), txt(orden.tipAmount), txt(orden.paidAmount)]).toEqual([
      '1000.00',
      '0.00',
      '1050.00',
      '50.00',
      '1050.00',
    ])
    expect(orden.orderDiscounts).toEqual([])
    expect(orden.payments.map(p => [txt(p.amount), txt(p.tipAmount)])).toEqual([['1000.00', '50.00']])
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: w.regla } })).currentUses).toBe(0)
    expect(txt((await prisma.customer.findUniqueOrThrow({ where: { id: w.cliente } })).totalSpent)).toBe('1000.00')
  })

  it.each(CAMINOS)(
    '🔴 %s: el descuento del catálogo se borró entre la sesión y el pago → se registra con los importes de la sesión, sin discountId',
    async camino => {
      await prisma.discount.delete({ where: { id: w.regla } })
      const { orden } = await ligaPagada(camino, { productos: true, descuento: true })
      expect([txt(orden.subtotal), txt(orden.discountAmount), txt(orden.total)]).toEqual(['1000.00', '150.00', '900.00'])
      expect(orden.orderDiscounts.map(f => [f.discountId, txt(f.amount), f.name])).toEqual([[null, '150.00', 'Promo 15']])
      expect(orden.payments.map(p => txt(p.amount))).toEqual(['850.00'])
    },
  )

  it('🔴 liga FIJA con descuento: factura directa y foto de la global dan el mismo concepto «Venta» 1000 − 150 = 850, sin propina', async () => {
    const { orden } = await ligaPagada('stripe', { productos: false, descuento: true })
    expect([txt(orden.subtotal), txt(orden.discountAmount), txt(orden.total)]).toEqual(['1000.00', '150.00', '900.00'])
    const directa = await loadOrderForCfdiFromDb(orden.id)
    expect(directa?.unsupportedReasons).toBeUndefined()
    expect(
      (directa!.order.items as any[]).map(it => [it.productName, txt(it.unitPrice), txt(new Prisma.Decimal(it.discountAmount))]),
    ).toEqual([['Venta', '1000.00', '150.00']])
    expect([directa!.paidCents, directa!.totalCents]).toEqual([85000, 85000])
    // La captura de la global congela los mismos conceptos (la extracción factura con éstos: base y descuento).
    const ticket = ticketParaGlobal(await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: ORDER_SELECT }))
    expect(ticket.ok).toBe(true)
    if (!ticket.ok) return
    expect(ticket.orden.paidCents).toBe(85000)
    expect(ticket.orden.conceptosReales?.map(r => [r.descripcion, r.precio, r.descuentoCents])).toEqual([['Venta', '1000.000000', 15000]])
  })

  it('liga FIJA sin descuento: el concepto de respaldo de hoy (lo pagado, sin descuento)', async () => {
    const { orden } = await ligaPagada('stripe', { productos: false, descuento: false })
    const directa = await loadOrderForCfdiFromDb(orden.id)
    expect((directa!.order.items as any[]).map(it => [it.productName, txt(it.unitPrice), Number(it.discountAmount)])).toEqual([
      ['Venta', '1000.00', 0],
    ])
    const ticket = ticketParaGlobal(await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: ORDER_SELECT }))
    expect(ticket.ok && ticket.orden.conceptosReales?.map(r => [r.precio, r.descuentoCents])).toEqual([['1000.000000', 0]])
  })

  it('liga CON PRODUCTOS con descuento: la factura lleva cada renglón con su reparto y suma 850', async () => {
    const { orden } = await ligaPagada('stripe', { productos: true, descuento: true })
    const directa = await loadOrderForCfdiFromDb(orden.id)
    expect(directa?.unsupportedReasons).toBeUndefined()
    expect(
      (directa!.order.items as any[]).map(it => [it.productName, txt(it.unitPrice), txt(new Prisma.Decimal(it.discountAmount))]),
    ).toEqual([
      ['Playera', '600.00', '90.00'],
      ['Gorra', '400.00', '60.00'],
    ])
    expect([directa!.paidCents, directa!.totalCents]).toEqual([85000, 85000])
  })

  it('🔴 recibo por correo: subtotal 1000, descuento 150, propina 50, total 900', async () => {
    const enviar = jest.spyOn(emailService, 'sendReceiptEmail').mockResolvedValue(true as never)
    try {
      const { orden, liga, sessionId } = await ligaPagada('stripe', { productos: true, descuento: true })
      await prisma.payment.update({ where: { id: orden.payments[0].id }, data: { receiptUrl: 'https://example.test/recibo' } })
      await sendPaymentLinkReceiptEmail(liga.shortCode, sessionId, w.emailCliente)
      const datos = enviar.mock.calls[0][1] as {
        subtotal?: number
        discountAmount?: number
        discounts?: { name: string; amount: number }[]
        tipAmount?: number
        totalAmount: number
      }
      expect([datos.subtotal, datos.discountAmount, datos.tipAmount, datos.totalAmount]).toEqual([1000, 150, 50, 900])
      expect(datos.discounts).toEqual([{ name: 'Promo 15', amount: 150 }])
    } finally {
      enviar.mockRestore()
    }
  })

  it('🔴 D7 Mercado Pago: el estado da el recibo de Avoqado, el mismo en cada consulta, con lo cobrado (1000 − 150 + 50)', async () => {
    const antes = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://dashboard.test'
    const avisos = jest.spyOn(logger, 'warn')
    try {
      const { orden, liga, sessionId } = await ligaPagada('mercadopago', { productos: false, descuento: true })
      // En Mercado Pago la sesión la marca COMPLETED el cobro (`executeMercadoPagoPaymentForPaymentLink`) o su aviso, no el finalizador.
      await prisma.checkoutSession.update({ where: { sessionId }, data: { status: 'COMPLETED', completedAt: new Date() } })
      // Dos pestañas a la vez la primera vez (Codex r1 #2): el candado del pago les da el mismo recibo.
      const [primera, segunda] = await Promise.all([
        getSessionStatus(liga.shortCode, sessionId),
        getSessionStatus(liga.shortCode, sessionId),
      ])
      const tercera = await getSessionStatus(liga.shortCode, sessionId)

      // Si el generador falla, el estado lo traga (no tumba la página): aquí se exige que no haya fallado, con su motivo.
      expect(avisos.mock.calls.filter(c => String(c[0]).includes('recibo de Avoqado'))).toEqual([])
      expect([primera.status, primera.payment === null]).toEqual(['COMPLETED', false])
      const recibos = await prisma.digitalReceipt.findMany({ where: { paymentId: orden.payments[0].id } })
      expect(recibos).toHaveLength(1)
      expect(primera.payment?.receiptUrl).toBe(`https://dashboard.test/receipts/public/${recibos[0].accessKey}`)
      expect([segunda.payment?.receiptUrl, tercera.payment?.receiptUrl]).toEqual([primera.payment?.receiptUrl, primera.payment?.receiptUrl])
      const t = ticketTotalsDelSnapshot(recibos[0].dataSnapshot)
      expect([t?.subtotal, t?.discount, t?.tip, t?.total]).toEqual([1000, 150, 50, 900])
      // Codex r1 #1: la venta quedó ligada a Ana por su correo, sin verificar; el recibo público no lleva sus datos.
      expect(orden.customerId).toBeTruthy()
      expect((recibos[0].dataSnapshot as { customer?: unknown }).customer).toBeUndefined()
      expect(JSON.stringify(recibos[0].dataSnapshot)).not.toContain(w.emailCliente)
    } finally {
      avisos.mockRestore()
      process.env.FRONTEND_URL = antes
    }
  })

  it('🔴 D7 Blumon: la sesión apunta a su pago y el estado da el recibo de Avoqado', async () => {
    const antes = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://dashboard.test'
    try {
      const { orden, liga, sessionId } = await ligaPagada('blumon', { productos: false, descuento: true })
      const sesion = await prisma.checkoutSession.findUniqueOrThrow({ where: { sessionId }, select: { paymentId: true } })
      expect(sesion.paymentId).toBe(orden.payments[0].id)

      const r = await getSessionStatus(liga.shortCode, sessionId)
      const recibo = await prisma.digitalReceipt.findFirstOrThrow({ where: { paymentId: orden.payments[0].id } })
      expect(r.payment?.receiptUrl).toBe(`https://dashboard.test/receipts/public/${recibo.accessKey}`)
    } finally {
      process.env.FRONTEND_URL = antes
    }
  })

  it('🔴 fix r1: un % topado por el catálogo (20 % con tope 100 sobre 1000) guarda el tope y un recálculo da 100, no 200', async () => {
    const { orden } = await ligaPagada('stripe', {
      productos: true,
      descuento: true,
      monto: 100,
      foto: { ...foto(), value: 20, name: 'Promo 20 tope 100' },
    })
    const [fila] = orden.orderDiscounts
    expect([fila.type, Number(fila.value), txt(fila.amount), (fila.reparto as { tope?: number }).tope]).toEqual([
      'PERCENTAGE',
      20,
      '100.00',
      100,
    ])
    const renglones = await prisma.orderItem.findMany({ where: { orderId: orden.id }, select: RENGLON_PARA_REPARTO_SELECT })
    const { montosRederivados } = importesDeLasFilas(renglones, await prisma.orderDiscount.findMany({ where: { orderId: orden.id } }))
    expect(montosRederivados.get(fila.id)).toBe(100)
  })

  it('un % sin tope (15 % = 150) no guarda tope', async () => {
    const { orden } = await ligaPagada('stripe', { productos: true, descuento: true })
    expect((orden.orderDiscounts[0].reparto as { tope?: number }).tope).toBeUndefined()
  })

  it.each([
    ...CAMINOS.map(c => [c, 'no cuadra con lo cobrado', { descuento: 150, base: 1000 }] as const),
    ...CAMINOS.map(c => [c, 'trae importes que no son números', { descuento: 'abc', base: null }] as const),
  ])(
    '🔴 fix r1: %s con un descuento guardado que %s → la venta de hoy (lo que cobró el banco), sin lanzar y con error en el log',
    async (camino, _caso, valores) => {
      const error = jest.spyOn(logger, 'error')
      try {
        const { orden, sessionId } = await ligaPagada(camino, {
          productos: false,
          descuento: false,
          guardado: { foto: foto(), ...valores },
        })
        expect([txt(orden.subtotal), txt(orden.discountAmount), txt(orden.total), txt(orden.paidAmount)]).toEqual([
          '1000.00',
          '0.00',
          '1050.00',
          '1050.00',
        ])
        expect(orden.orderDiscounts).toEqual([])
        expect(orden.payments.map(p => [txt(p.amount), txt(p.tipAmount)])).toEqual([['1000.00', '50.00']])
        expect((await prisma.discount.findUniqueOrThrow({ where: { id: w.regla } })).currentUses).toBe(0)
        expect(error).toHaveBeenCalledWith(expect.stringContaining('no cuadra con lo cobrado'), expect.objectContaining({ sessionId }))
      } finally {
        error.mockRestore()
      }
    },
  )
})

/** hz:37752219:D3: la comisión sale de TODO lo cobrado (venta + propina) y el neto también, como en la terminal y en la devolución. */
describe('el neto del cobro de una liga lleva la propina', () => {
  const depositoEsperado = async () => {
    const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10)
    const dias = await loadDepositCandidates(m.venueId, dia(-1), dia(1), 'America/Mexico_City', 0)
    return dias.reduce((s, d) => s + d.netCents, 0)
  }

  it.each([
    // 1.16 % de 1050 = 12.18. Con la base sin propina daban neto 987.82 y 1.22 %.
    ['stripe', 1218, '1037.82', '0.0116'],
    ['mercadopago', 1218, '1037.82', '0.0116'],
    ['blumon', 0, '1050.00', '0.0000'],
  ] as const)(
    '🔴 %s: 1000 + propina 50 con comisión de %i centavos → neto %s; al devolver todo, el neto y el depósito esperado quedan en 0',
    async (camino, comisionCents, neto, tasa) => {
      const { orden } = await ligaPagada(camino, { productos: false, descuento: false, comisionCents })
      const [cobro] = orden.payments
      expect([txt(cobro.amount), txt(cobro.tipAmount), txt(cobro.feeAmount), txt(cobro.netAmount), cobro.feePercentage.toFixed(4)]).toEqual(
        ['1000.00', '50.00', txt(new Prisma.Decimal(comisionCents).div(100)), neto, tasa],
      )
      expect(await depositoEsperado()).toBe(105000 - comisionCents)

      // `viaOnlineOrders`: la puerta por la que se anota lo que Stripe ya devolvió, con la comisión que regresó.
      await issueRefund({
        venueId: m.venueId,
        paymentId: cobro.id,
        amount: 105000,
        reason: 'CANCELLED_ORDER',
        staffId: m.owner,
        viaOnlineOrders: true,
        platformFeeRefundCents: comisionCents,
      })
      const suma = await prisma.payment.aggregate({
        where: { orderId: orden.id },
        _sum: { amount: true, tipAmount: true, netAmount: true },
      })
      expect([txt(suma._sum.amount), txt(suma._sum.tipAmount), txt(suma._sum.netAmount)]).toEqual(['0.00', '0.00', '0.00'])
      expect(await depositoEsperado()).toBe(0)
    },
  )

  it.each(CAMINOS)('%s: sin propina, el neto de siempre (lo cobrado menos la comisión)', async camino => {
    const comisionCents = camino === 'blumon' ? 0 : 1160
    const { orden } = await ligaPagada(camino, { productos: false, descuento: false, propina: 0, comisionCents })
    expect(orden.payments.map(p => txt(p.netAmount))).toEqual([txt(new Prisma.Decimal(100000 - comisionCents).div(100))])
  })
})

/** hz:42319dbd:D2: Mercado Pago le regresa al negocio la comisión de Avoqado en proporción a lo que se devuelve; se anota con la devolución. */
describe('anotar la devolución de un cobro de Mercado Pago lleva la comisión que regresa', () => {
  const pagada = async (camino: Camino, comisionCents = 1218) =>
    (await ligaPagada(camino, { productos: false, descuento: false, comisionCents })).orden.payments[0]
  const devolver = (paymentId: string, amount: number, extra: Partial<Parameters<typeof issueRefund>[0]> = {}) =>
    issueRefund({ venueId: m.venueId, paymentId, amount, reason: 'CANCELLED_ORDER', staffId: m.owner, ...extra })
  const fila = async (id: string) => {
    const p = await prisma.payment.findUniqueOrThrow({ where: { id } })
    return [txt(p.amount), txt(p.tipAmount), txt(p.feeAmount), txt(p.netAmount)]
  }

  it('🔴 todo: regresa la comisión completa y cobro + devolución suman 0', async () => {
    const cobro = await pagada('mercadopago')
    const r = await devolver(cobro.id, 105000)
    expect(await fila(r.refundId)).toEqual(['-1000.00', '-50.00', '-12.18', '-1037.82'])
    const suma = await prisma.payment.aggregate({ where: { orderId: cobro.orderId }, _sum: { feeAmount: true, netAmount: true } })
    expect([txt(suma._sum.feeAmount), txt(suma._sum.netAmount)]).toEqual(['0.00', '0.00'])
  })

  it('🔴 en partes: cada una su proporción, y la que completa el cobro se lleva el centavo que sobra', async () => {
    const cobro = await pagada('mercadopago', 1000)
    const comisiones: Array<string | null> = []
    for (let i = 0; i < 3; i++) comisiones.push((await fila((await devolver(cobro.id, 35000)).refundId))[2])
    expect(comisiones).toEqual(['-3.33', '-3.33', '-3.34'])
  })

  it('🔴 en partes que terminan en un centavo: al devolver todo, cobro y devoluciones suman 0 (Codex r1 #2)', async () => {
    const cobro = await pagada('mercadopago')
    for (const cents of [24000, 24000, 24000, 24000, 8999, 1]) await devolver(cobro.id, cents)
    const suma = await prisma.payment.aggregate({ where: { orderId: cobro.orderId }, _sum: { feeAmount: true, netAmount: true } })
    expect([txt(suma._sum.feeAmount), txt(suma._sum.netAmount)]).toEqual(['0.00', '0.00'])
  })

  it('🔴 la misma llave otra vez contesta la misma devolución, sin sumar comisión', async () => {
    const cobro = await pagada('mercadopago')
    const idempotencyKey = `d2-${m.key}`.slice(0, 64)
    const primera = await devolver(cobro.id, 52500, { idempotencyKey })
    const segunda = await devolver(cobro.id, 52500, { idempotencyKey })
    expect(segunda.refundId).toBe(primera.refundId)
    expect((await fila(primera.refundId))[2]).toBe('-6.09')
    expect(await prisma.payment.count({ where: { orderId: cobro.orderId, type: 'REFUND' } })).toBe(1)
  })

  it('🔴 una parte a saldo a favor: con ésa no regresa nada, y el resto por Mercado Pago lleva sólo su proporción', async () => {
    const cobro = await pagada('mercadopago')
    await prisma.customer.update({ where: { id: w.cliente }, data: { phone: '+525512345678' } })
    await prepararMediosDeSaldoAFavor(m.venueId)
    const abonar: AbonarSaldoAFavor = (tx, refundPaymentId, preparado, abono) =>
      abonarSaldoAFavorEnTx(tx, {
        preparado,
        monto: new Prisma.Decimal(abono.montoCents).div(100),
        staffId: m.owner,
        origen: { orderId: abono.orderId, refundPaymentId },
        folio: refundPaymentId.slice(-6),
        tipo: 'REEMBOLSO',
      })
    const aSaldo = await devolver(cobro.id, 52500, { aSaldoAFavor: { customerId: w.cliente, abonar } })
    const alMedio = await devolver(cobro.id, 52500)
    expect([(await fila(aSaldo.refundId))[2], (await fila(alMedio.refundId))[2]]).toEqual(['0.00', '-6.09'])
  })

  describe('en la contabilidad', () => {
    const periodo = formatInTimeZone(new Date(), 'America/Mexico_City', 'yyyy-MM')
    /** Genera las pólizas del mes y contesta lo que dejaron por cuenta (cargos − abonos, en centavos), sin las cuentas en 0. */
    const saldosDelLibro = async () => {
      await seedBaseChart(m.venueId, {})
      await seedDefaultMappings(m.venueId, {})
      await generatePoliciesForVenue(m.venueId, { period: periodo })
      const lineas = await prisma.journalLine.findMany({
        where: { journalEntry: { venueId: m.venueId } },
        select: { debitCents: true, creditCents: true, ledgerAccount: { select: { name: true } } },
        take: 200,
      })
      const saldos: Record<string, number> = {}
      for (const l of lineas) saldos[l.ledgerAccount.name] = (saldos[l.ledgerAccount.name] ?? 0) + l.debitCents - l.creditCents
      return { movimientos: lineas.length, saldos: Object.fromEntries(Object.entries(saldos).filter(([, c]) => c !== 0)) }
    }

    it('🔴 todo devuelto en partes que acaban en un centavo: no queda nada en bancos, comisiones ni propinas (Codex r2 #2)', async () => {
      const cobro = await pagada('mercadopago')
      for (const cents of [23400, 23400, 23400, 23400, 11399, 1]) await devolver(cobro.id, cents)
      const { movimientos, saldos } = await saldosDelLibro()
      expect(movimientos).toBeGreaterThan(0)
      // Ventas y sus devoluciones son dos cuentas: se cancelan entre sí.
      expect(Object.keys(saldos)).toHaveLength(2)
      expect(Object.values(saldos).reduce((a, b) => a + b, 0)).toBe(0)
    })

    const incluir = (includeInAccounting: boolean) =>
      prisma.merchantFiscalConfig.updateMany({ where: { ecommerceMerchantId: w.canal }, data: { includeInAccounting } })

    it('🔴 la venta no está en el libro (comercio excluido, luego incluido con el mes cerrado): devolver no inventa comisión (Codex r2 #1, r4 #1)', async () => {
      await incluir(false)
      const cobro = await pagada('mercadopago')
      await devolver(cobro.id, 5000, { tipRefundCents: 5000 })
      expect((await saldosDelLibro()).movimientos).toBe(0) // su venta no está en el libro (hz:42319dbd:D4)

      await prisma.payment.update({ where: { id: cobro.id }, data: { createdAt: subMonths(new Date(), 1) } })
      // Al volver a incluirlo entran las dos devoluciones sin su venta: límite aceptado en hz:42319dbd:D4.
      await incluir(true)
      await devolver(cobro.id, 11600, { tipRefundCents: 0 })
      const { saldos } = await saldosDelLibro()
      expect(saldos).not.toHaveProperty('Comisiones bancarias')
      expect(saldos['Bancos nacionales']).toBe(-16600)
    })

    const cuentaDe = async (movementType: 'PROCESSOR_FEE' | 'BANK_RECEIPT') => {
      const { id, ledgerAccountId } = await prisma.accountMapping.findFirstOrThrow({ where: { organizationId: m.orgId, movementType } })
      return { id, ledgerAccountId: ledgerAccountId! }
    }

    it.each([
      ['se desactiva', { isActive: false }],
      ['recibe una subcuenta', { isPostable: false }],
    ])(
      '🔴 la cuenta de comisiones %s después de la venta: la devolución entra sin comisión y no detiene la corrida (Codex r5 #1, r6 #1)',
      async (_, data) => {
        const cobro = await pagada('mercadopago')
        await saldosDelLibro()
        const { ledgerAccountId } = await cuentaDe('PROCESSOR_FEE')
        await prisma.ledgerAccount.update({ where: { id: ledgerAccountId }, data })
        await devolver(cobro.id, 105000)
        // Lo de antes de D2: la comisión se queda como gasto.
        expect((await saldosDelLibro()).saldos).toMatchObject({ 'Comisiones bancarias': 1218, 'Bancos nacionales': -1218 })
      },
    )

    it.each([
      ['se corrige después de la venta (Codex r5 #3)', false],
      ['se corrige mientras otra corrida asienta la venta (Codex r6 #2)', true],
    ])('🔴 la comisión estaba asignada al banco y %s: devolver todo no inventa utilidad', async (_, aLaVez) => {
      const cobro = await pagada('mercadopago')
      await seedBaseChart(m.venueId, {})
      await seedDefaultMappings(m.venueId, {})
      const comisiones = await cuentaDe('PROCESSOR_FEE')
      const asignar = (ledgerAccountId: string) => prisma.accountMapping.update({ where: { id: comisiones.id }, data: { ledgerAccountId } })
      await asignar((await cuentaDe('BANK_RECEIPT')).ledgerAccountId)
      expect((await saldosDelLibro()).saldos).toMatchObject({ 'Bancos nacionales': 105000 })
      await asignar(comisiones.ledgerAccountId)
      await devolver(cobro.id, 105000)
      // La otra corrida: ésta leyó «falta la póliza de la venta» y al escribirla recibe la que ya existía.
      if (aLaVez) jest.spyOn(prisma.journalEntry, 'findMany').mockResolvedValueOnce([])
      const { saldos } = await saldosDelLibro()
      expect(Object.keys(saldos)).toHaveLength(2) // ventas y sus devoluciones
      expect(Object.values(saldos).reduce((a, b) => a + b, 0)).toBe(0)
    })

    it.each(CAMINOS)(
      '🔴 hz:42319dbd:D4 · comercio excluido (%s): ni la venta ni su devolución entran a las pólizas ni al reporte',
      async camino => {
        await incluir(false)
        const cobro = await pagada(camino)
        await devolver(cobro.id, 52500)
        expect((await saldosDelLibro()).movimientos).toBe(0)
        const hoy = formatInTimeZone(new Date(), 'America/Mexico_City', 'yyyy-MM-dd')
        const r = await getIncomeStatement(m.venueId, { from: hoy, to: hoy })
        expect(r.fiscalRevenue).toMatchObject({ grossSalesCents: 0, refundsCents: 0, netRevenueCents: 0, ivaCents: 0 })
        // «¿Cuánto gané?» lo sigue viendo todo.
        expect(r.revenue).toMatchObject({ grossSalesCents: 100000, refundsCents: 50000 })
      },
    )

    it('🔴 hz:42319dbd:D4 · lo excluye mientras se generan: entran las dos o ninguna, nunca la venta sola', async () => {
      const cobro = await pagada('stripe')
      await devolver(cobro.id, 105000)
      const leer = prisma.payment.findMany.bind(prisma.payment)
      const espia = jest.spyOn(prisma.payment, 'findMany').mockImplementationOnce((async (a: Prisma.PaymentFindManyArgs) => {
        const cobros = await leer(a)
        await incluir(false)
        return cobros
      }) as never)
      const { movimientos, saldos } = await saldosDelLibro()
      espia.mockRestore()
      expect(movimientos).toBeGreaterThan(0)
      // La comisión de Stripe no regresó: se queda como gasto. Lo demás se cancela.
      expect(saldos).toMatchObject({ 'Comisiones bancarias': 1218, 'Bancos nacionales': -1218 })
      expect(saldos).not.toHaveProperty('Otros acreedores diversos a corto plazo')
    })

    it('🔴 el dueño excluye el comercio con la venta ya en el libro: su devolución entra y la anula (Codex r3 #2)', async () => {
      const cobro = await pagada('mercadopago')
      expect((await saldosDelLibro()).saldos).toMatchObject({ 'Comisiones bancarias': 1218 })
      await incluir(false)
      await devolver(cobro.id, 105000)
      const { saldos } = await saldosDelLibro()
      expect(Object.keys(saldos)).toHaveLength(2) // ventas y sus devoluciones
      expect(Object.values(saldos).reduce((a, b) => a + b, 0)).toBe(0)
    })
  })

  it('por Stripe no se calcula: ahí se lee, y sin leerla sigue en 0', async () => {
    const cobro = await pagada('stripe')
    expect((await fila((await devolver(cobro.id, 105000)).refundId)).slice(2)).toEqual(['0.00', '-1050.00'])
  })
})
