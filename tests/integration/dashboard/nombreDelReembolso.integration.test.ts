/**
 * hz:801a9cf9:D6, contra Postgres REAL: el reembolso de un pedido de app (o de la tarjeta de otra terminal) decía «Otro» en Ventas, en
 * la cuenta y en su recibo. Los reembolsos los escriben los servicios de verdad; aquí sólo se siembra el cobro, como lo deja su entrada.
 */
import prisma from '@/utils/prismaClient'
import { DeliveryProvider, Prisma } from '@prisma/client'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { generateAndStoreReceipt } from '@/services/dashboard/receipt.dashboard.service'
import { issueRefund, type IssueRefundInput } from '@/services/dashboard/refund.dashboard.service'
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'
import { applyDeliveryRefund } from '@/services/delivery-channels/core/applyDeliveryRefund.service'
import { ensureDeliveryTenderType } from '@/services/delivery-channels/core/deliveryTenderProvisioning.service'
import { getOrder } from '@/services/mobile/order.mobile.service'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'
import { createExchange } from '@/services/exchanges/exchange.service'
import { conNombreDelCobro } from '@/services/shared/nombreDelPago'
import { generateDigitalReceipt } from '@/services/tpv/digitalReceipt.tpv.service'
import { seedClothingSale } from '../exchanges/seedExchange'
import { limpiarVenue } from './sembrarCobroParaReembolso'

jest.setTimeout(60000)

const OTRA_TERMINAL = 'Tarjeta (terminal externa)'

describe('El nombre de un reembolso es el de su cobro (hz:801a9cf9:D6)', () => {
  let venueId = ''
  let staffId = ''
  let n = 0

  beforeAll(async () => {
    const datos = await setupTestData()
    venueId = datos.venue.id
    staffId = datos.staff[0].id
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.digitalReceipt.deleteMany({ where: { payment: { venueId } } })
    await limpiarVenue(venueId)
    await teardownTestData()
  })

  /** Un cobro `OTHER` sin `tenderLabel`: el de una app lleva su código y su tipo de pago; el de otra terminal, sólo el texto del botón. */
  async function cobrar(externalSource: string) {
    const app = Object.values(DeliveryProvider).find(p => p === externalSource)
    const tender = app ? await ensureDeliveryTenderType(venueId, app) : null
    const externo = `d6-${Date.now()}-${++n}`
    const cien = new Prisma.Decimal(100)
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: externo,
        externalId: `${externalSource}:${externo}`,
        type: app ? 'DELIVERY' : 'TAKEOUT',
        source: app ? 'DELIVERY_PLATFORM' : 'TPV',
        status: 'COMPLETED',
        completedAt: new Date(),
        subtotal: cien,
        taxAmount: 0,
        total: cien,
        paidAmount: cien,
        remainingBalance: 0,
        paymentStatus: 'PAID',
      },
    })
    const pago = await prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        amount: cien,
        tipAmount: 0,
        netAmount: cien,
        feeAmount: 0,
        feePercentage: 0,
        method: 'OTHER',
        source: app ? 'DELIVERY_PLATFORM' : 'OTHER',
        status: 'COMPLETED',
        type: 'REGULAR',
        fundsFlow: 'EXTERNAL_RECORDED',
        externalSource,
        tenderTypeId: tender?.id,
      },
    })
    return { order, pago, externo }
  }

  const reembolsar = async (paymentId: string, extra: Partial<IssueRefundInput> = {}) =>
    (await issueRefund({ venueId, paymentId, amount: 4000, reason: 'RETURNED_GOODS', staffId, ...extra })).refundId

  /** Cómo se llama ese reembolso en cada lugar que lo pinta. */
  async function nombres(refundId: string, orderId: string) {
    const [lista, detalle, cuenta] = [
      await getTransactions(venueId, 1, 50),
      await getTransactionDetail(venueId, refundId),
      await getOrder(venueId, orderId),
    ]
    return [lista.data, [detalle], cuenta.payments].map(filas => filas.find(f => f.id === refundId)?.tenderLabel)
  }

  it.each([
    ['UBER_EATS', 'Uber Eats'],
    ['RAPPI', 'Rappi'],
    ['DIDI_FOOD', 'DiDi Food'],
    [OTRA_TERMINAL, 'Tarjeta (otra terminal)'],
  ])('🔴 %s: lista, detalle, cuenta y recibo dicen «%s», y la fila guardada no cambia', async (fuente, nombre) => {
    const { order, pago } = await cobrar(fuente)
    const refundId = await reembolsar(pago.id)

    expect(await nombres(refundId, order.id)).toEqual([nombre, nombre, nombre])
    const recibo = await generateAndStoreReceipt(venueId, refundId)
    expect((recibo.dataSnapshot as any).payment).toMatchObject({ method: 'OTHER', tenderLabel: nombre })
    // Lo que leen el turno, la caja y la póliza sigue exactamente como antes: el nombre se lee, no se escribe.
    const fila = await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })
    expect(fila).toMatchObject({ method: 'OTHER', tenderLabel: null, externalSource: null, fundsFlow: 'EXTERNAL_RECORDED' })
    expect(fila.amount.toString()).toBe('-40')
  })

  it('🔴 el contracargo que reporta la app, que no guarda cuál cobro devolvió, también dice «Uber Eats»', async () => {
    const { order, externo } = await cobrar('UBER_EATS')
    await applyDeliveryRefund({ externalOrderId: externo, provider: 'UBER_EATS', montoDevuelto: '30.00', motivo: 'reporte' })
    const { id } = await prisma.payment.findFirstOrThrow({ where: { venueId, orderId: order.id, type: 'REFUND' } })

    expect(await nombres(id, order.id)).toEqual(['Uber Eats', 'Uber Eats', 'Uber Eats'])
    expect(((await generateDigitalReceipt(id)).dataSnapshot as any).payment.tenderLabel).toBe('Uber Eats')
  })

  it('🔴 hz:801a9cf9:D9: en el turno del panel, su reembolso baja el renglón de la tarjeta de otra terminal', async () => {
    const turno = await prisma.shift.create({ data: { venueId, staffId, startTime: new Date(Date.now() - 60_000), status: 'OPEN' } })
    const { pago } = await cobrar(OTRA_TERMINAL)
    await prisma.payment.update({ where: { id: pago.id }, data: { shiftId: turno.id } })
    const refundId = await reembolsar(pago.id)
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).shiftId).toBe(turno.id)

    const { paymentMethodBreakdown } = await getShiftById(venueId, turno.id)
    expect(paymentMethodBreakdown).toEqual([
      expect.objectContaining({
        method: 'OTHER',
        total: 60,
        count: 2,
        children: [{ label: 'Tarjeta (otra terminal)', total: 60, tips: 0, count: 2 }],
      }),
    ])
    await prisma.shift.update({ where: { id: turno.id }, data: { status: 'CLOSED', endTime: new Date() } })
  })

  // Codex r1 #2: el cobro conserva su texto libre («PayPal») y el reembolso caía en el renglón genérico, que quedaba en negativo.
  it.each([
    ['DIGITAL_WALLET', 'PayPal', 'PayPal', 'Cartera digital'],
    ['DIGITAL_WALLET', 'RAPPI', 'Rappi', 'Cartera digital'],
    ['OTHER', 'Clip', 'Clip', 'Otro'],
  ] as const)('🔴 D9 · %s cobrado con «%s»: su reembolso baja «%s» y no «%s»', async (method, fuente, nombre, generico) => {
    const turno = await prisma.shift.create({ data: { venueId, staffId, startTime: new Date(Date.now() - 60_000), status: 'OPEN' } })
    const { pago } = await cobrar(fuente)
    await prisma.payment.update({ where: { id: pago.id }, data: { method, shiftId: turno.id } })
    const sinFuente = await cobrar('')
    await prisma.payment.update({ where: { id: sinFuente.pago.id }, data: { method, externalSource: null, shiftId: turno.id } })
    await reembolsar(pago.id)

    const [fila] = (await getShiftById(venueId, turno.id)).paymentMethodBreakdown
    expect(fila).toMatchObject({ method, total: 160, count: 3 })
    expect(fila.children).toEqual([
      { label: generico, total: 100, tips: 0, count: 1 },
      { label: nombre, total: 60, tips: 0, count: 2 },
    ])
    await prisma.shift.update({ where: { id: turno.id }, data: { status: 'CLOSED', endTime: new Date() } })
  })

  // Codex r1 #1: ese reembolso apunta al crédito del cambio (`originalPaymentId`); el dinero salió de la raíz (`rootPaymentId`).
  it('🔴 D9 · devolver la prenda de un cambio baja el renglón con que se pagó la original', async () => {
    const s = await seedClothingSale()
    try {
      await prisma.payment.update({
        where: { id: s.payments[0].id },
        data: { method: 'OTHER', source: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: OTRA_TERMINAL },
      })
      const { exchange } = await createExchange(s.input())
      const { refundId } = await issueRefund({
        venueId: s.venueId,
        staffId: s.staffId,
        paymentId: exchange.paymentIds[0],
        amount: 50000,
        reason: 'RETURNED_GOODS',
      })

      expect((await getTransactionDetail(s.venueId, refundId))?.tenderLabel).toBe('Tarjeta (otra terminal)')
      const otro = (await getShiftById(s.venueId, s.shift.id)).paymentMethodBreakdown.find((r: { method: string }) => r.method === 'OTHER')!
      expect(otro.total).toBe(0)
      expect(otro.children).toContainEqual({ label: 'Tarjeta (otra terminal)', total: 0, tips: 0, count: 2 })
      expect(otro.children!.filter((h: { total: number }) => h.total !== 0)).toEqual([])
    } finally {
      await s.cleanup()
    }
  })

  it('devuelto por transferencia, no dice el nombre del cobro: el dinero salió por otro lado', async () => {
    // Un vale sí puede devolverse por otro medio; una tarjeta, nunca (`sePuedeEscogerComoDevolver`).
    const tarjeta = await cobrar(OTRA_TERMINAL)
    await expect(reembolsar(tarjeta.pago.id, { refundMethod: 'BANK_TRANSFER' })).rejects.toThrow('mismo medio')
    const { order, pago } = await cobrar('Vale')
    await prisma.payment.update({ where: { id: pago.id }, data: { tenderLabel: 'Vale' } })
    const refundId = await reembolsar(pago.id, { refundMethod: 'BANK_TRANSFER' })

    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).method).toBe('BANK_TRANSFER')
    expect(await nombres(refundId, order.id)).toEqual([null, null, null])
  })

  it('con otra forma de pago que la del cobro no toma su nombre, y otra sucursal no lee nada', async () => {
    const { pago } = await cobrar('RAPPI')
    const refundId = await reembolsar(pago.id)
    const fila = { id: refundId, type: 'REFUND', method: 'OTHER', tenderLabel: null }

    expect(await conNombreDelCobro(prisma, 'otra-sucursal', [fila])).toEqual([fila])
    // Como la raíz de un Cambio (`resolveChainRefund`): regresó por OTRO medio que también es `OTHER`.
    await prisma.payment.update({ where: { id: refundId }, data: { tenderTypeId: null } })
    expect(await conNombreDelCobro(prisma, venueId, [fila])).toEqual([fila])
  })
})
