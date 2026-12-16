/**
 * D19 · un abono devuelto vuelve a deberse (founder 10-nov «A»; nube 12-nov). El recorrido contra Postgres:
 *
 *   cuenta $100 · abono $50 en efectivo · el panel devuelve ese abono
 *     ⇒ la fila del reembolso guarda `reopenedAmount = 50` y la cuenta guarda pagado $0 / falta $100 (sigue PARTIAL)
 *     ⇒ «Liquidar» del panel cobra $100, no $50
 *     ⇒ el POS cobra $50 en efectivo: queda PARTIAL debiendo $50 (antes PAGADA) y el barrido de «pagada pero abierta» no la elige
 *   y la regla del 18-ago: una venta cerrada que se reembolsa sigue cerrada, sin nada reabierto.
 *
 *   D649: si la cuenta es una venta de VALES, su sesión viva sube la versión (y dice PARTIALLY_PAID): sin eso el POS descarta la
 *   respuesta con menos pagado y sigue proponiendo «Cobrar saldo» por $50. Si otra caja tiene la sesión, el reembolso no la espera
 *   y la sube justo después de su commit (segunda vuelta): la otra caja puede revertir sin subirla.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { settleOrder } from '@/services/dashboard/order.dashboard.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { findPaidButOpenOrders } from '@/services/shared/pagadaPeroAbierta'
import { computeOrderBalance, PAGO_PARA_SALDO_SELECT } from '@/services/shared/orderBalance'
import * as aviso from '@/services/shared/avisoDeCuentaCambiada'
import * as saldoReabierto from '@/services/shared/saldoReabiertoAlReembolsar'
import { runClaimedPaymentEffect, type PaymentEffectKind } from '@/services/tpv/paymentEffects.service'
import { limpiarVenue, sembrarCobro } from '../dashboard/sembrarCobroParaReembolso'

jest.setTimeout(60000)

const d = (v: number | string) => new Prisma.Decimal(v)

/** Una cuenta VIVA de $100 con un abono de $50 en efectivo: PARTIAL, falta $50. */
async function cuentaConAbono(venueId: string, staffId: string) {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `D19-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      subtotal: d(100),
      taxAmount: d(0),
      tipAmount: d(0),
      total: d(100),
      paidAmount: d(50),
      remainingBalance: d(50),
      paymentStatus: 'PARTIAL',
      createdById: staffId,
    },
  })
  const abono = await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: d(50),
      tipAmount: d(0),
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      splitType: 'EQUALPARTS',
      source: 'TPV',
      processedById: staffId,
      feePercentage: 0,
      feeAmount: d(0),
      netAmount: d(50),
    },
  })
  return { order, abono }
}

async function saldoDe(venueId: string, orderId: string) {
  const o = await prisma.order.findFirstOrThrow({
    where: { id: orderId, venueId },
    select: {
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      contratoDePrecio: true,
      taxAmount: true,
      status: true,
      paidAmount: true,
      remainingBalance: true,
      paymentStatus: true,
      payments: { where: { status: 'COMPLETED' }, select: PAGO_PARA_SALDO_SELECT },
    },
  })
  return { guardado: o, calculado: computeOrderBalance(o, o.payments) }
}

describe('D19 · el abono devuelto vuelve a deberse (Postgres)', () => {
  let testData: Awaited<ReturnType<typeof setupTestData>>
  let venueId: string
  let staffId: string

  beforeAll(async () => {
    testData = await setupTestData()
    venueId = testData.venue.id
    staffId = testData.staff[0].id
  })

  afterAll(async () => {
    await limpiarVenue(venueId)
    await teardownTestData()
  })

  it('🔴 el panel devuelve el abono de $50: la cuenta vuelve a deber $100, guardado y calculado', async () => {
    const { order, abono } = await cuentaConAbono(venueId, staffId)
    const avisar = jest.spyOn(aviso, 'avisarQueCambioLaCuenta')

    const r = await issueRefund({ venueId, paymentId: abono.id, amount: 5000, reason: 'OTHER', staffId })

    // hz:d9cc7052:D2: el plano de mesas dice lo que falta, así que se entera de que volvió a deberse.
    expect(avisar).toHaveBeenCalledWith(venueId, order.id)
    avisar.mockRestore()
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(fila.type).toBe('REFUND')
    expect(fila.amount.toString()).toBe('-50')
    expect(fila.reopenedAmount?.toString()).toBe('50')
    expect(fila.reopenedTipAmount?.toString()).toBe('0')

    const { guardado, calculado } = await saldoDe(venueId, order.id)
    expect(guardado.paidAmount.toString()).toBe('0')
    expect(guardado.remainingBalance.toString()).toBe('100')
    // El estado de cobro NO se toca (Codex plan r2 #2): sigue PARTIAL, como hoy.
    expect(guardado.paymentStatus).toBe('PARTIAL')
    expect(calculado.remainingBalance.toString()).toBe('100')
    expect(calculado.isFullyPaid).toBe(false)
  })

  it('🔴 «Liquidar» del panel cobra los $100 que se deben, no $50', async () => {
    const { order, abono } = await cuentaConAbono(venueId, staffId)
    await issueRefund({ venueId, paymentId: abono.id, amount: 5000, reason: 'OTHER', staffId })

    const liquidado = await settleOrder(venueId, order.id, undefined, staffId)

    expect(liquidado.settledAmount).toBe(100)
    const { guardado, calculado } = await saldoDe(venueId, order.id)
    expect(guardado.paymentStatus).toBe('PAID')
    // $50 del abono − $50 devueltos + $100 de la liquidación = $100 netos: la cuenta de $100 quedó cubierta de verdad.
    expect(calculado.paidAmount.toString()).toBe('100')
  })

  it('🔴 el POS cobra $50 en efectivo después: la cuenta queda PARTIAL debiendo $50 (antes se cerraba PAGADA) y el barrido no la elige', async () => {
    const { order, abono } = await cuentaConAbono(venueId, staffId)
    await issueRefund({ venueId, paymentId: abono.id, amount: 5000, reason: 'OTHER', staffId })

    await payCashOrder(venueId, order.id, { amount: 5000, tip: 0, staffId, idempotencyKey: `d19-pos-${order.id}` })

    const { guardado, calculado } = await saldoDe(venueId, order.id)
    expect([guardado.paymentStatus, guardado.remainingBalance.toString()]).toEqual(['PARTIAL', '50'])
    expect(calculado.remainingBalance.toString()).toBe('50')
    const candidatas = await findPaidButOpenOrders(prisma, { graceMs: 0, limit: 100, since: new Date(Date.now() - 60 * 60 * 1000) })
    expect(candidatas.map(c => c.id)).not.toContain(order.id)
  })

  it('🔴 revisión de la Mac (12-nov): devolver POR ARTÍCULOS un producto de $30 de una cuenta que todavía debe NO reabre (es devolución de producto, no de abono): sigue faltando $50, no $80', async () => {
    // Cuenta de $100 con dos productos ($70 + $30), abono de $50. Se devuelve el producto de $30 por artículos: el negocio
    // conserva $20 y los productos que quedan valen $70 ⇒ faltan $50. Si reabriera, pediría $80 (cobraría $100 netos por $70).
    const { order, abono } = await cuentaConAbono(venueId, staffId)
    const producto = testData.products[0]
    await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: producto.id,
        productName: producto.name,
        quantity: 1,
        unitPrice: d(70),
        taxAmount: d(0),
        total: d(70),
      },
    })
    const devuelto = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: producto.id,
        productName: producto.name,
        quantity: 1,
        unitPrice: d(30),
        taxAmount: d(0),
        total: d(30),
      },
    })

    const r = await issueRefund({
      venueId,
      paymentId: abono.id,
      items: [{ orderItemId: devuelto.id, quantity: 1 }],
      reason: 'RETURNED_GOODS',
      staffId,
    })

    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(fila.amount.toString()).toBe('-30')
    expect(fila.reopenedAmount).toBeNull()
    expect(fila.reopenedTipAmount).toBeNull()
    const { guardado, calculado } = await saldoDe(venueId, order.id)
    expect([guardado.paidAmount.toString(), guardado.remainingBalance.toString(), guardado.paymentStatus]).toEqual(['50', '50', 'PARTIAL'])
    expect(calculado.remainingBalance.toString()).toBe('50')
  })

  it('REGRESIÓN 18-ago: una venta CERRADA (PAID) que se reembolsa sigue cerrada y no reabre nada', async () => {
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 10000 })

    const r = await issueRefund({ venueId, paymentId: pago.id, amount: 4000, reason: 'OTHER', staffId })

    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(fila.reopenedAmount).toBeNull()
    expect(fila.reopenedTipAmount).toBeNull()
    const { guardado, calculado } = await saldoDe(venueId, pago.orderId!)
    expect(guardado.paymentStatus).toBe('PAID')
    expect(guardado.remainingBalance.toString()).toBe('0')
    expect(calculado.isFullyPaid).toBe(true)
  })

  describe('D649 · venta de VALES: la sesión viva se entera del abono devuelto', () => {
    const terminales: string[] = []
    const sesiones: string[] = []

    async function sesionDeVales(orderId: string, status: 'MATERIALIZED' | 'PARTIALLY_PAID', version: number) {
      const terminal = await prisma.terminal.create({
        data: {
          venueId,
          name: 'caja de vales D649',
          serialNumber: `d649-${randomUUID().slice(0, 8)}`,
          type: 'TPV_ANDROID',
          deviceUid: `d649-uid-${randomUUID().slice(0, 8)}`,
          canCheckoutAreaTickets: true,
        } as Prisma.TerminalUncheckedCreateInput,
      })
      terminales.push(terminal.id)
      const sesion = await prisma.areaTicketCheckoutSession.create({
        data: {
          venueId,
          terminalId: terminal.id,
          idempotencyKey: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000),
          orderId,
          status,
          version,
        } as Prisma.AreaTicketCheckoutSessionUncheckedCreateInput,
      })
      sesiones.push(sesion.id)
      return sesion
    }
    const sesionAhora = (id: string) =>
      prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id }, select: { status: true, version: true } })

    afterAll(async () => {
      await prisma.areaTicketCheckoutSession.deleteMany({ where: { id: { in: sesiones } } })
      await prisma.terminal.deleteMany({ where: { id: { in: terminales } } })
    })

    it('🔴 sesión MATERIALIZED (abono por otro canal): el reembolso sube su versión y la deja PARTIALLY_PAID', async () => {
      const { order, abono } = await cuentaConAbono(venueId, staffId)
      const sesion = await sesionDeVales(order.id, 'MATERIALIZED', 3)

      await issueRefund({ venueId, paymentId: abono.id, amount: 5000, reason: 'OTHER', staffId })

      expect(await sesionAhora(sesion.id)).toEqual({ status: 'PARTIALLY_PAID', version: 4 })
      const { guardado } = await saldoDe(venueId, order.id)
      expect([guardado.paidAmount.toString(), guardado.remainingBalance.toString()]).toEqual(['0', '100'])
      // Subida en la misma transacción: no queda la red durable.
      expect(await prisma.paymentEffect.count({ where: { orderId: order.id, kind: 'SUBIR_VERSION_DE_VALES' } })).toBe(0)
    })

    it('sesión PARTIALLY_PAID (abono por la sesión): sólo sube su versión', async () => {
      const { order, abono } = await cuentaConAbono(venueId, staffId)
      const sesion = await sesionDeVales(order.id, 'PARTIALLY_PAID', 5)

      await issueRefund({ venueId, paymentId: abono.id, amount: 5000, reason: 'OTHER', staffId })

      expect(await sesionAhora(sesion.id)).toEqual({ status: 'PARTIALLY_PAID', version: 6 })
    })

    /** La subida de la segunda vuelta va DESPUÉS del commit y no la espera el reembolso: se mira hasta que llega (o no llega). */
    async function sesionAlFinal(id: string, esperado: { status: string; version: number }) {
      const hasta = Date.now() + 8_000
      let ahora = await sesionAhora(id)
      while (Date.now() < hasta && (ahora.status !== esperado.status || ahora.version !== esperado.version)) {
        await new Promise(r => setTimeout(r, 50))
        ahora = await sesionAhora(id)
      }
      return ahora
    }

    /** Otra caja toma la sesión (sesión → vales → cuenta) y avisa; `luego` corre con la sesión tomada, cuando el test la suelta. */
    function otraCajaConLaSesion(sesionId: string, luego: (tx: Prisma.TransactionClient) => Promise<void>) {
      let soltar!: () => void
      const suelta = new Promise<void>(r => (soltar = r))
      let avisar!: () => void
      const tomada = new Promise<void>(r => (avisar = r))
      const termina = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sesionId} FOR UPDATE`
          avisar()
          await suelta
          await luego(tx)
        },
        { timeout: 30_000 },
      )
      return { tomada, soltar, termina }
    }

    async function reembolsoSinEsperar(venueIdDe: string, abonoId: string) {
      let reloj: NodeJS.Timeout | undefined
      try {
        return await Promise.race([
          issueRefund({ venueId: venueIdDe, paymentId: abonoId, amount: 5000, reason: 'OTHER', staffId }).then(() => 'terminó'),
          new Promise(r => (reloj = setTimeout(() => r('esperó a la otra caja'), 10_000))),
        ])
      } finally {
        clearTimeout(reloj)
      }
    }

    it('otra caja tiene la sesión y sólo la leía: el reembolso NO la espera, reabre igual y, al soltarla, la sesión sube', async () => {
      const { order, abono } = await cuentaConAbono(venueId, staffId)
      const sesion = await sesionDeVales(order.id, 'MATERIALIZED', 3)
      const otraCaja = otraCajaConLaSesion(sesion.id, async () => {})
      await otraCaja.tomada
      try {
        expect(await reembolsoSinEsperar(venueId, abono.id)).toBe('terminó')
      } finally {
        otraCaja.soltar()
        await otraCaja.termina
      }

      expect(await sesionAlFinal(sesion.id, { status: 'PARTIALLY_PAID', version: 4 })).toEqual({ status: 'PARTIALLY_PAID', version: 4 })
      const { guardado } = await saldoDe(venueId, order.id)
      expect(guardado.remainingBalance.toString()).toBe('100')
    })

    it('🔴 segunda vuelta: el cobro de la otra caja espera la cuenta y acaba RECHAZADO (revierte): la versión sube igual', async () => {
      const { order, abono } = await cuentaConAbono(venueId, staffId)
      const sesion = await sesionDeVales(order.id, 'MATERIALIZED', 3)
      // Como `payCashOrder` con `ctx.rechazoDelPersonal`: sesión → (vales) → cuenta, y el rechazo se lanza ya con los candados.
      const otraCaja = otraCajaConLaSesion(sesion.id, async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`
        throw new Error('rechazo del personal')
      })
      await otraCaja.tomada
      try {
        // Mientras la otra caja tiene la sesión (en la vida real, esperando la cuenta que el reembolso tiene).
        expect(await reembolsoSinEsperar(venueId, abono.id)).toBe('terminó')
      } finally {
        otraCaja.soltar()
        await expect(otraCaja.termina).rejects.toThrow('rechazo del personal')
      }

      expect(await sesionAlFinal(sesion.id, { status: 'PARTIALLY_PAID', version: 4 })).toEqual({ status: 'PARTIALLY_PAID', version: 4 })
      const { guardado } = await saldoDe(venueId, order.id)
      expect([guardado.paidAmount.toString(), guardado.remainingBalance.toString()]).toEqual(['0', '100'])
    })

    it('🔴 subida durable (Codex r3): la subida inmediata no llega (proceso muerto, base caída) y el efecto encolado la sube', async () => {
      const { order, abono } = await cuentaConAbono(venueId, staffId)
      const sesion = await sesionDeVales(order.id, 'MATERIALIZED', 3)
      const sinSubidaInmediata = jest.spyOn(saldoReabierto, 'subirVersionDeValesTrasCommit').mockResolvedValue(undefined)
      const otraCaja = otraCajaConLaSesion(sesion.id, async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`
        throw new Error('rechazo del personal')
      })
      await otraCaja.tomada
      try {
        expect(await reembolsoSinEsperar(venueId, abono.id)).toBe('terminó')
      } finally {
        otraCaja.soltar()
        await expect(otraCaja.termina).rejects.toThrow('rechazo del personal')
      }
      expect(sinSubidaInmediata).toHaveBeenCalledWith({ venueId, sessionId: sesion.id })
      sinSubidaInmediata.mockRestore()
      // Nadie la subió: sin la red, la caja seguiría proponiendo $50.
      expect(await sesionAhora(sesion.id)).toEqual({ status: 'MATERIALIZED', version: 3 })

      const reembolso = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, type: 'REFUND' } })
      const efecto = await prisma.paymentEffect.findFirstOrThrow({ where: { paymentId: reembolso.id, kind: 'SUBIR_VERSION_DE_VALES' } })
      expect(efecto).toMatchObject({ status: 'PENDING', venueId, orderId: order.id, payload: { sessionId: sesion.id } })

      // El trabajador de siempre: lo reclama (como `claimPaymentEffects`) y lo corre.
      const claimToken = randomUUID()
      const leaseUntil = new Date(Date.now() + 120_000)
      await prisma.paymentEffect.update({ where: { id: efecto.id }, data: { status: 'PROCESSING', claimToken, leaseUntil, attempts: 1 } })
      const hecho = await runClaimedPaymentEffect({
        ...efecto,
        kind: efecto.kind as PaymentEffectKind,
        payload: efecto.payload as Prisma.InputJsonValue,
        claimToken,
        leaseUntil,
        attempts: 1,
      })

      expect(hecho).toBe(true)
      expect(await sesionAhora(sesion.id)).toEqual({ status: 'PARTIALLY_PAID', version: 4 })
      expect((await prisma.paymentEffect.findUniqueOrThrow({ where: { id: efecto.id } })).status).toBe('DONE')
      const { guardado } = await saldoDe(venueId, order.id)
      expect([guardado.paidAmount.toString(), guardado.remainingBalance.toString()]).toEqual(['0', '100'])
    })
  })
})
