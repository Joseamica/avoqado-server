/**
 * 🔴 CARACTERIZACIÓN — lo que `issueRefund` (reembolso del dashboard) escribe HOY, fila por fila.
 *
 * Se escribió contra el código de ANTES de extraer el núcleo `writeRefundInTx` y pasó en verde
 * sobre él. Es la red del refactor: si una sola cifra del camino del dashboard cambia al pasar
 * por el núcleo compartido, cae aquí. No es un deseo: si algún valor parece raro, es lo que el
 * código hacía, y se cambia con su propia decisión, nunca "de paso".
 *
 * Diferencias admitidas: `processorData.provenance` (llave nueva, aditiva, del spec del KDS
 * de Uber §3.1; las comparaciones de `processorData` la omiten) y `processorData.originalMethod`
 * (spec 2026-09-30: el alcance fiscal de un reembolso sigue a su venta; se escribe SIEMPRE y
 * por eso va declarada en lo esperado, para que la prueba demuestre que se escribe).
 */
import prisma from '@/utils/prismaClient'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getTenderCommissionsReport } from '@/services/dashboard/tenderType.dashboard.service'
import { abrirTurno, crearCanalEnLinea, limpiarVenue, sembrarCobro } from './sembrarCobroParaReembolso'

jest.setTimeout(60000)

const sinProcedencia = (pd: unknown) => {
  const { provenance: _ignorada, ...resto } = (pd ?? {}) as Record<string, unknown>
  return resto
}

describe('CARACTERIZACION issueRefund (dashboard) — la fila exacta de hoy', () => {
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

  // D6 (hz:b315a89d:D6): antes entraba, devolvía $30 de una pieza de $60 y dejaba 1.5 por devolver.
  it('media pieza se rechaza y no escribe nada; la pieza completa sigue saliendo después', async () => {
    const producto = testData.products[0]
    const { pago, items } = await sembrarCobro({
      venueId,
      staffId,
      saleCents: 12000,
      items: [{ productId: producto.id, productName: producto.name, quantity: 2, totalCents: 12000 }],
    })
    const devolver = (quantity: number) =>
      issueRefund({ venueId, paymentId: pago.id, items: [{ orderItemId: items[0].id, quantity }], reason: 'RETURNED_GOODS', staffId })

    await expect(devolver(0.5)).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.payment.count({ where: { orderId: pago.orderId, type: 'REFUND' } })).toBe(0)

    const entera = await devolver(1)
    expect(entera).toMatchObject({ amount: 60, remainingRefundable: 60 })

    // Codex r1: una media guardada ANTES de esta regla se termina por artículo, como hoy (el panel manda lo que queda).
    const { processorData } = await prisma.payment.findUniqueOrThrow({ where: { id: entera.refundId } })
    const vieja = {
      ...(processorData as object),
      refundedItems: [{ orderItemId: items[0].id, quantity: 0.5, amountCents: 3000, amount: 30 }],
    }
    await prisma.payment.update({ where: { id: entera.refundId }, data: { amount: -30, processorData: vieja } })
    await prisma.payment.update({ where: { id: pago.id }, data: { processorData: {} } })
    expect(await devolver(1.5)).toMatchObject({ amount: 90, remainingRefundable: 0 })
  })

  // Sin turno vivo: el reembolso queda FUERA de turno y deja la conciliación pendiente.
  // Va primero porque el turno vivo de la prueba siguiente es único por venue.
  it('CARACTERIZACION: un reembolso por ARTÍCULO sin turno vivo', async () => {
    const producto = testData.products[0]
    const { pago, items } = await sembrarCobro({
      venueId,
      staffId,
      saleCents: 12000,
      items: [{ productId: producto.id, productName: producto.name, quantity: 2, totalCents: 12000 }],
    })

    const r = await issueRefund({
      venueId,
      paymentId: pago.id,
      items: [{ orderItemId: items[0].id, quantity: 1 }],
      reason: 'RETURNED_GOODS',
      staffId,
    })
    expect(r).toEqual({
      refundId: expect.any(String),
      originalPaymentId: pago.id,
      amount: 60,
      remainingRefundable: 60,
      status: 'COMPLETED',
    })

    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(fila.type).toBe('REFUND')
    expect(fila.status).toBe('COMPLETED')
    expect(fila.amount.toString()).toBe('-60')
    expect(fila.tipAmount.toString()).toBe('0')
    expect(fila.netAmount.toString()).toBe('-60')
    expect(fila.method).toBe('CASH')
    expect(fila.shiftId).toBeNull()
    expect(fila.idempotencyKey).toBeNull()
    expect(fila.processor).toBe('dashboard')
    expect(sinProcedencia(fila.processorData)).toEqual({
      originalPaymentId: pago.id,
      originalMethod: 'CASH',
      refundReason: 'RETURNED_GOODS',
      note: null,
      amountCents: 6000,
      amount: 60,
      refundedItems: [
        {
          orderItemId: items[0].id,
          quantity: 1,
          amountCents: 6000,
          amount: 60,
          productName: producto.name,
          productId: producto.id,
          // hz:4df666f1:D1: a cuánto estaba el renglón entero al devolver; lo lee la comisión por categoría.
          lineChargedCents: 12000,
          lineQuantity: 2,
        },
      ],
      shiftBackfilled: false,
    })

    const conciliacion = await prisma.activityLog.findFirst({ where: { venueId, entityId: r.refundId, action: 'PAYMENT_WITHOUT_SHIFT' } })
    expect(conciliacion?.data).toMatchObject({
      status: 'PENDING',
      reason: 'NO_SHIFT',
      paymentId: r.refundId,
      orderId: pago.orderId,
      channel: 'issueRefund',
      amountPesos: '-60.00',
      totalPesos: '-60.00',
    })
  })

  it('CARACTERIZACION: un reembolso por IMPORTE deja la fila exacta de hoy', async () => {
    const turnoVivo = await abrirTurno(venueId, staffId)
    const { pago, tender } = await sembrarCobro({ venueId, staffId, saleCents: 20000, tipCents: 1000, commissionPercent: 30 })

    const r = await issueRefund({ venueId, paymentId: pago.id, amount: 5000, reason: 'OTHER', staffId })
    expect(r).toEqual({
      refundId: expect.any(String),
      originalPaymentId: pago.id,
      amount: 50,
      remainingRefundable: 160,
      status: 'COMPLETED',
    })

    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId } })
    expect(fila.type).toBe('REFUND')
    expect(fila.status).toBe('COMPLETED')
    expect(fila.amount.toString()).toBe('-47.62') // proporcional venta/propina, como hoy
    expect(fila.tipAmount.toString()).toBe('-2.38')
    expect(fila.netAmount.toString()).toBe('-50')
    expect(fila.feeAmount.toString()).toBe('0')
    expect(fila.tenderCommissionAmount).toBeNull() // hoy NO revierte comisión
    expect(fila.tenderCommissionPercent).toBeNull()
    expect(fila.shiftId).toBe(turnoVivo.id) // hoy reclama el turno de HOY
    expect(fila.processedById).toBe(staffId)
    expect(fila.orderId).toBe(pago.orderId)
    expect(fila.method).toBe('OTHER')
    expect(fila.tenderTypeId).toBe(tender!.id)
    expect(fila.tenderRevision).toBe(1)
    expect(fila.tenderLabel).toBe('Uber Eats')
    expect(fila.tenderCountsAsCash).toBe(false)
    expect(fila.tenderCaptureTip).toBe(true)
    expect(fila.tenderSatFormaPago).toBe('99')
    expect(fila.fundsFlow).toBe('EXTERNAL_RECORDED')
    expect(fila.source).toBe('TPV')
    expect(fila.processor).toBe('dashboard')
    expect(fila.idempotencyKey).toBeNull()
    expect(sinProcedencia(fila.processorData)).toEqual({
      originalPaymentId: pago.id,
      originalMethod: 'OTHER',
      refundReason: 'OTHER',
      note: null,
      amountCents: 5000,
      amount: 50,
      shiftBackfilled: true,
    })

    // El turno vivo se DESCUENTA en el mismo CAS que lo reclama.
    const turno = await prisma.shift.findUniqueOrThrow({ where: { id: turnoVivo.id } })
    expect(turno.totalSales.toString()).toBe('-47.62')
    expect(turno.totalTips.toString()).toBe('-2.38')

    // El acumulado vive en el pago ORIGINAL: venta + propina, en pesos y centavos.
    const original = await prisma.payment.findUniqueOrThrow({ where: { id: pago.id } })
    expect(original.processorData).toEqual({
      refundedAmount: 50,
      refundedAmountCents: 5000,
      refunds: [{ refundPaymentId: r.refundId, amount: 50, amountCents: 5000, reason: 'OTHER', at: expect.any(String) }],
    })

    const vtx = await prisma.venueTransaction.findFirstOrThrow({ where: { paymentId: r.refundId } })
    expect({
      type: vtx.type,
      gross: vtx.grossAmount.toString(),
      fee: vtx.feeAmount.toString(),
      net: vtx.netAmount.toString(),
      status: vtx.status,
    }).toEqual({
      type: 'REFUND',
      gross: '-50',
      fee: '0',
      net: '-50',
      status: 'SETTLED',
    })

    expect(await prisma.activityLog.count({ where: { venueId, entityId: r.refundId, action: 'PAYMENT_WITHOUT_SHIFT' } })).toBe(0)
  })

  it('CARACTERIZACION: el reporte de tender NO incluye ese reembolso', async () => {
    const ayer = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const manana = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    const reporte = await getTenderCommissionsReport(venueId, { from: ayer, to: manana })
    // Un solo tipo con comisión en este venue: el del cobro de $200 de la prueba anterior.
    expect(reporte.rows).toHaveLength(1)
    expect(reporte.rows[0]).toMatchObject({ count: 1, gross: 200, commission: 60, net: 140 }) // los $200 del cobro, sin restar el reembolso
  })
})

// hz:866db0a4:D4: lo cobrado por internet nunca sumó al turno de la caja, así que devolverlo no se lo resta.
describe('issueRefund y el turno abierto de la caja', () => {
  let venueId: string
  let staffId: string
  let turnoId: string
  let canalId: string

  beforeAll(async () => {
    const testData = await setupTestData()
    venueId = testData.venue.id
    staffId = testData.staff[0].id
    canalId = (await crearCanalEnLinea(venueId)).id
    turnoId = (await abrirTurno(venueId, staffId)).id
  })

  beforeEach(() => prisma.shift.update({ where: { id: turnoId }, data: { totalSales: 1000, totalTips: 100 } }))

  afterAll(async () => {
    await limpiarVenue(venueId)
    await teardownTestData()
  })

  const turno = () => prisma.shift.findUniqueOrThrow({ where: { id: turnoId } })
  const totales = async () => {
    const { totalSales, totalTips } = await turno()
    return [totalSales.toFixed(2), totalTips.toFixed(2)]
  }
  const devolver = (paymentId: string, amount: number) => issueRefund({ venueId, paymentId, amount, reason: 'OTHER', staffId })

  it('una liga de pago sin turno, en dos partes y con propina: el turno queda igual y la devolución queda registrada', async () => {
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 20000, tipCents: 2000, ecommerceMerchantId: canalId })
    const antes = await turno()

    const parcial = await devolver(pago.id, 5500)
    const resto = await devolver(pago.id, 16500)

    expect([parcial, resto]).toMatchObject([
      { amount: 55, remainingRefundable: 165 },
      { amount: 165, remainingRefundable: 0 },
    ])
    expect(await turno()).toEqual(antes)
    const filas = await prisma.payment.findMany({
      where: { orderId: pago.orderId, type: 'REFUND' },
      orderBy: { createdAt: 'asc' },
      take: 5,
    })
    expect(filas.map(f => [f.shiftId, f.amount.toFixed(2), f.tipAmount.toFixed(2), f.status])).toEqual([
      [null, '-50.00', '-5.00', 'COMPLETED'],
      [null, '-150.00', '-15.00', 'COMPLETED'],
    ])
    expect(filas.map(f => (f.processorData as { shiftBackfilled?: boolean }).shiftBackfilled)).toEqual([false, false])
    // No es una devolución que se quedó sin turno: nadie la tiene que conciliar.
    const pendientes = { venueId, entityId: { in: filas.map(f => f.id) }, action: 'PAYMENT_WITHOUT_SHIFT' }
    expect(await prisma.activityLog.count({ where: pendientes })).toBe(0)
  })

  // Borrar el canal en el panel deja al cobro sin él (`onDelete: SetNull`); el dinero sigue sin haber entrado por la caja.
  it('una liga cuyo canal ya se borró tampoco le resta', async () => {
    const canal = await crearCanalEnLinea(venueId, 'borrado')
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 10000, ecommerceMerchantId: canal.id })
    await prisma.ecommerceMerchant.delete({ where: { id: canal.id } })
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: pago.id } })).ecommerceMerchantId).toBeNull()
    await devolver(pago.id, 10000)
    expect(await totales()).toEqual(['1000.00', '100.00'])
  })

  it('un cobro de caja con su turno le resta al turno abierto, como hoy', async () => {
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 20000, tipCents: 2000, shiftId: turnoId })
    const { refundId } = await devolver(pago.id, 22000)
    expect(await totales()).toEqual(['800.00', '80.00'])
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).shiftId).toBe(turnoId)
  })

  it('un cobro de la terminal que se quedó sin turno también le resta, como hoy', async () => {
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 10000 })
    const { refundId } = await devolver(pago.id, 10000)
    expect(await totales()).toEqual(['900.00', '100.00'])
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).shiftId).toBe(turnoId)
  })

  it('un cobro en línea que sí entró a un turno le resta, como hoy', async () => {
    const { pago } = await sembrarCobro({ venueId, staffId, saleCents: 10000, shiftId: turnoId, ecommerceMerchantId: canalId })
    await devolver(pago.id, 10000)
    expect(await totales()).toEqual(['900.00', '100.00'])
  })
})
